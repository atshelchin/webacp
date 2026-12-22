// Headless Chrome over the DevTools Protocol with Bun's built-in WebSocket and
// fetch (zero dependencies). Chrome always gets a fresh profile directory, and
// only the process started here is ever stopped.
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const CHROME = process.env.CHROME ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export interface Chrome {
	port: number;
	/** The browser process (only this one is ever stopped). */
	pid: number;
	page(): Promise<Page>;
	close(): Promise<void>;
}

/** `args`: extra command-line switches, e.g. `--autoplay-policy=no-user-gesture-required`. */
/** A computer with a mouse. A build server has none, and there Chrome lays the
 * page out for touch: rows without their hover buttons. Tests that want a
 * touch screen ask for one on the page. */
const MOUSE = ['--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4'];

export async function launchChrome(port: number, tmp: string, args: string[] = []): Promise<Chrome> {
	const profile = mkdtempSync(join(tmp, 'chrome-'));
	const proc = Bun.spawn(
		[CHROME, '--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--hide-scrollbars', ...MOUSE, ...args, 'about:blank'],
		{ stdout: 'ignore', stderr: 'ignore' },
	);
	const deadline = Date.now() + 15_000;
	for (;;) {
		try {
			if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) break;
		} catch {
			// not up yet
		}
		if (Date.now() > deadline || proc.exitCode !== null) {
			proc.kill();
			throw new Error(`Chrome did not start on port ${port}`);
		}
		await Bun.sleep(100);
	}
	const pages: Page[] = [];
	return {
		port,
		pid: proc.pid,
		async page() {
			const target = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json();
			const page = await Page.connect(target.webSocketDebuggerUrl);
			pages.push(page);
			return page;
		},
		async close() {
			for (const p of pages) p.ws.close();
			proc.kill();
			await proc.exited;
			rmSync(profile, { recursive: true, force: true });
		},
	};
}

export interface Problem {
	kind: 'exception' | 'console' | 'csp';
	text: string;
}

export class Page {
	ws: WebSocket;
	#seq = 0;
	#pending = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
	/** Uncaught exceptions, console errors and CSP violations since the last navigation was opened. */
	problems: Problem[] = [];
	listeners = new Set<(method: string, params: any) => void>();

	private constructor(ws: WebSocket) {
		this.ws = ws;
		ws.onmessage = (e) => {
			const m = JSON.parse(String(e.data));
			if (m.id !== undefined) {
				const p = this.#pending.get(m.id);
				this.#pending.delete(m.id);
				if (m.error) p?.reject(new Error(`${m.error.message} (${m.error.code})`));
				else p?.resolve(m.result);
				return;
			}
			this.#event(m.method, m.params);
			for (const l of this.listeners) l(m.method, m.params);
		};
	}

	static async connect(url: string): Promise<Page> {
		const ws = new WebSocket(url);
		await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = reject)));
		const page = new Page(ws);
		await Promise.all(['Page.enable', 'Runtime.enable', 'Log.enable'].map((m) => page.send(m)));
		// Records CSP violations in the page itself, whatever the console says.
		await page.send('Page.addScriptToEvaluateOnNewDocument', {
			source: `addEventListener('securitypolicyviolation', (e) => console.error('CSP violation: ' + e.violatedDirective + ' ' + e.blockedURI));`,
		});
		return page;
	}

	#event(method: string, params: any) {
		if (method === 'Runtime.exceptionThrown') {
			const d = params.exceptionDetails;
			this.problems.push({ kind: 'exception', text: d.exception?.description ?? d.text });
		} else if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
			const text = params.args.map((a: any) => a.value ?? a.description ?? '').join(' ');
			this.problems.push({ kind: /CSP|Content Security Policy/.test(text) ? 'csp' : 'console', text });
		} else if (method === 'Log.entryAdded' && (params.entry.level === 'error' || params.entry.source === 'security')) {
			const text = `${params.entry.text}${params.entry.url ? ` (${params.entry.url})` : ''}`;
			this.problems.push({ kind: /Content Security Policy/.test(text) || params.entry.source === 'security' ? 'csp' : 'console', text });
		}
	}

	send(method: string, params: object = {}): Promise<any> {
		const id = ++this.#seq;
		return new Promise((resolve, reject) => {
			this.#pending.set(id, { resolve, reject });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}

	/** Evaluates `expression` (awaiting promises) and returns its JSON value. */
	async eval<T = any>(expression: string): Promise<T> {
		const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
		if (r.exceptionDetails) throw new Error(`eval failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}\n${expression}`);
		return r.result.value as T;
	}

	/** Waits until `expression` is truthy; returns its value. */
	async waitFor<T = any>(expression: string, what: string, ms = 10_000): Promise<T> {
		const end = Date.now() + ms;
		for (;;) {
			const v = await this.eval<T>(expression).catch(() => undefined);
			if (v) return v;
			if (Date.now() > end) throw new Error(`timed out: ${what}`);
			await Bun.sleep(50);
		}
	}

	async goto(url: string, ready = 'document.readyState === "complete"') {
		await this.send('Page.navigate', { url });
		await this.waitFor(ready, `load ${url}`);
	}

	async reload() {
		await this.send('Page.reload', { ignoreCache: false });
		await Bun.sleep(200);
		await this.waitFor('document.readyState === "complete"', 'reload');
	}

	/** A real click (trusted, with user activation) at the centre of the element. */
	async click(selector: string) {
		const box = await this.waitFor<{ x: number; y: number } | null>(
			`(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; e.scrollIntoView({ block: 'center' }); const r = e.getBoundingClientRect(); return r.width ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null; })()`,
			`clickable ${selector}`,
		);
		for (const type of ['mousePressed', 'mouseReleased']) {
			await this.send('Input.dispatchMouseEvent', { type, x: box!.x, y: box!.y, button: 'left', clickCount: 1 });
		}
	}

	async type(text: string) {
		await this.send('Input.insertText', { text });
	}

	async key(key: 'Enter' | 'Escape' | 'Tab') {
		const code = { Enter: 13, Escape: 27, Tab: 9 }[key];
		await this.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, windowsVirtualKeyCode: code, ...(key === 'Enter' ? { text: '\r' } : {}) });
		await this.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key, windowsVirtualKeyCode: code });
	}

	async viewport(width: number, height: number, dark = false) {
		await this.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: width < 600 });
		await this.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: dark ? 'dark' : 'light' }] });
	}

	async screenshot(path: string, fullPage = false) {
		const r = await this.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: fullPage });
		await Bun.write(path, Buffer.from(r.data, 'base64'));
	}
}
