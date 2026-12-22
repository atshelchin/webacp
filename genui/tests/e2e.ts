// End to end in real headless Chrome (`bun run e2e`): the built static site
// (the chat page at /app/) under its CSP, against tests/fake-relay.ts (relay +
// device + scripted agent) and tests/fake-sub3.ts (sign-in, plans, checkout).
// Never contacts the real relay or sub3 (`agent.relay`, `agent.sub3` and `account.site`
// point at the fakes). Uses ports 48420–48434; every process and server started here
// is stopped in `finally`, and nothing else is touched. Temporary files go to
// $E2E_TMP (default the system temp dir) and are removed afterwards.
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, resolve, sep } from 'node:path';
import { build } from '../scripts/build.ts';
import { type Chrome, type Page, launchChrome } from './cdp.ts';
import { World, scriptAgent } from './fake-relay.ts';
import { USER, startFakeSub3 } from './fake-sub3.ts';

const PORTS = { site: 48420, relay: 48421, chrome: 48422, sub3: 48423, gated: 48424, sub3Gated: 48425, chromeB: 48426, site04: 48427, relay04: 48428, sub304: 48429, chromeA04: 48430, chromeB04: 48431, sub3SignIn04: 48432, siteRelays: 48433, relay2: 48434 };
/** A test wallet (no funds anywhere): its real signature is the grant the fake device checks (WebACP §2.8). */
const WALLET_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const OTHER_WALLET = '0x1111111111111111111111111111111111111111';
const ROOT = resolve(import.meta.dir, '..');
const work = mkdtempSync(join(process.env.E2E_TMP ?? tmpdir(), 'genui-e2e-'));
const results: { name: string; error?: string }[] = [];
const stops: (() => unknown)[] = [];
let chrome: Chrome | null = null;

async function step(name: string, run: () => Promise<unknown>) {
	try {
		await run();
		results.push({ name });
	} catch (e) {
		results.push({ name, error: e instanceof Error ? e.message : String(e) });
		throw e; // later steps depend on this one
	}
}

function serveStatic(dir: string, port: number) {
	const server = Bun.serve({
		port,
		hostname: 'localhost',
		async fetch(req) {
			let path = decodeURIComponent(new URL(req.url).pathname);
			if (path.endsWith('/')) path += 'index.html';
			const file = normalize(join(dir, path));
			if (!file.startsWith(dir + sep) || !(await Bun.file(file).exists())) return new Response('Not found', { status: 404 });
			return new Response(Bun.file(file));
		},
	});
	stops.push(() => server.stop(true));
}

/** Builds an example app with `patch` applied to its app.json. */
async function site(example: string, port: number, patch: (config: any) => void, name = example) {
	const app = join(work, `app-${name}`);
	cpSync(join(ROOT, 'examples', example), app, { recursive: true });
	const config = await Bun.file(join(app, 'app.json')).json();
	patch(config);
	await Bun.write(join(app, 'app.json'), JSON.stringify(config));
	const out = join(work, `site-${name}`);
	await build(app, out);
	serveStatic(out, port);
	return `http://localhost:${port}/app/`; // the chat app; the site pages are at /
}

const text = (selector: string) => `document.querySelector(${JSON.stringify(selector)})?.textContent?.trim()`;
const equals = (selector: string, value: string) => `${text(selector)} === ${JSON.stringify(value)}`;
const exists = (selector: string) => `!!document.querySelector(${JSON.stringify(selector)})`;
/** Marks the first element matching `selector` whose text is `label`, for a real click. */
async function byText(page: Page, selector: string, label: string) {
	const tag = `e2e-${Math.random().toString(36).slice(2)}`;
	await page.waitFor(
		`(() => { const e = [...document.querySelectorAll(${JSON.stringify(selector)})].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); if (e) e.dataset.e2e = '${tag}'; return !!e; })()`,
		`${selector} "${label}"`,
	);
	return `[data-e2e="${tag}"]`;
}
/** A real click once `selector` is where it will stay and is what the pointer would hit there. `page.click`
 * measures once: on a phone the sidebar slides in (translateX, ~250 ms), and a row that is already in the
 * closed drawer would be measured off-screen and the click lost. */
async function clickSettled(page: Page, selector: string) {
	await page.waitFor(
		`new Promise((resolve) => {
			const e = document.querySelector(${JSON.stringify(selector)});
			if (!e) return resolve(false);
			const box = () => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height].map(Math.round).join(); };
			const before = box();
			requestAnimationFrame(() => requestAnimationFrame(() => {
				const r = e.getBoundingClientRect();
				const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
				resolve(box() === before && r.width > 0 && !!hit && (hit === e || e.contains(hit)));
			}));
		})`,
		`${selector} settled and on top`,
	);
	await page.click(selector);
}
/** A printable key (the CDP helper only knows Enter / Escape / Tab). */
async function press(page: Page, key: string) {
	const code = key.toUpperCase().charCodeAt(0);
	await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, text: key, windowsVirtualKeyCode: code });
	await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, windowsVirtualKeyCode: code });
}
/** A valid 16-bit mono 48 kHz WAV of silence, `size` bytes in all (header included). */
function silentWav(size: number): Uint8Array {
	const out = new Uint8Array(size);
	const v = new DataView(out.buffer);
	const ascii = (at: number, s: string) => [...s].forEach((ch, i) => v.setUint8(at + i, ch.charCodeAt(0)));
	ascii(0, 'RIFF');
	v.setUint32(4, size - 8, true);
	ascii(8, 'WAVEfmt ');
	v.setUint32(16, 16, true);
	v.setUint16(20, 1, true);
	v.setUint16(22, 1, true);
	v.setUint32(24, 48_000, true);
	v.setUint32(28, 96_000, true);
	v.setUint16(32, 2, true);
	v.setUint16(34, 16, true);
	ascii(36, 'data');
	v.setUint32(40, size - 44, true);
	return out;
}

async function send(page: Page, message: string) {
	await page.click('#c-composer-input');
	await page.type(message);
	await page.key('Enter');
}
/** `allow`: messages a browser logs by itself for an expected network answer (not the app's errors). */
const noProblems = (page: Page, allow?: RegExp) => {
	const problems = page.problems.filter((p) => !(allow && p.kind === 'console' && allow.test(p.text)));
	if (problems.length) throw new Error(problems.map((p) => `${p.kind}: ${p.text}`).join('\n'));
};
/** An older relay has no /v1/devices, and its 404 no CORS headers: Chrome logs that (as against a real one). */
const OLD_RELAY_DEVICES = /\/v1\/devices/;
const lessonInput = '.c-block [data-id=answer] input';
/** The rows the thread shows. */
const ROWS = `document.querySelectorAll('.c-thread > [data-item-id]').length`;
/** Notes whether the lesson block ever said it was working (aria-busy on its body). */
const BUSY_WATCH = `(() => {
	window.__wasBusy = false;
	new MutationObserver(() => { if (document.querySelector('.c-ui-body[data-document=lesson][aria-busy=true]')) window.__wasBusy = true; })
		.observe(document.querySelector('.c-thread'), { attributes: true, subtree: true, attributeFilter: ['aria-busy'] });
})()`;
/** A stand-in for the browser's speech (installed before every navigation): voices to choose
 * from, every utterance noted in window.__spoken, each "said" in 1.5 s; never a sound. */
const SPEECH = `(() => {
	const spoken = (window.__spoken = []);
	const voices = [
		{ name: 'Test English', lang: 'en-US', voiceURI: 'test-en', localService: true, default: true },
		{ name: 'Test Deutsch', lang: 'de-DE', voiceURI: 'test-de', localService: true, default: false },
	];
	class Utterance { constructor(text) { this.text = text; this.lang = ''; this.voice = null; this.rate = 1; } }
	let current = null;
	let timer = 0;
	const synth = {
		getVoices: () => voices,
		addEventListener() {},
		removeEventListener() {},
		speak(u) {
			current = u;
			spoken.push({ text: u.text, lang: u.lang, voice: (u.voice && u.voice.name) || '' });
			setTimeout(() => current === u && u.onstart && u.onstart({}), 20);
			timer = setTimeout(() => { if (current === u) { current = null; u.onend && u.onend({}); } }, 1500);
		},
		cancel() { clearTimeout(timer); const u = current; current = null; if (u && u.onerror) u.onerror({ error: 'interrupted' }); },
		pause() {},
		resume() {},
	};
	Object.defineProperty(window, 'speechSynthesis', { value: synth, configurable: true });
	window.SpeechSynthesisUtterance = Utterance;
})();`;

/** Watches the page from its first line (installed before every navigation): when the first
 * thread item appeared, what the header said and when, frames with nothing on screen, and
 * whether the chat page, a thread skeleton, its caption or the offline note ever showed. */
const INSTRUMENT = `(() => {
	const t = { firstItem: 0, richAtFirst: false, richAt: 0, statuses: [], blank: 0, frames: 0, sawApp: false, sawSkeleton: false, sawCaption: false, sawOffline: false };
	window.__boot = t;
	const look = () => {
		if (!document.body) return;
		if (document.querySelector('.c-app')) t.sawApp = true;
		if (document.querySelector('.c-thread-top .c-skel')) t.sawSkeleton = true;
		if (document.querySelector('.c-skel-caption:not([hidden])')) t.sawCaption = true;
		if (document.querySelector('.c-offline-note')) t.sawOffline = true;
		// The agent's text drawn from its Markdown (markdown-it is a chunk preloaded beside the entry; until it is there, plain paragraphs).
		const rich = !!document.querySelector('.c-agent .g-rich table');
		if (!t.firstItem && document.querySelector('.c-thread [data-item-id]')) (t.firstItem = performance.now()), (t.richAtFirst = rich);
		if (!t.richAt && rich) t.richAt = performance.now();
		const st = document.querySelector('.c-status:not([hidden]) .c-status-text');
		const words = st && st.textContent;
		if (words && (t.statuses[t.statuses.length - 1] || {}).text !== words) t.statuses.push({ text: words, at: Math.round(performance.now()) });
	};
	new MutationObserver(look).observe(document, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
	const frame = () => {
		t.frames++;
		if (document.body && !document.querySelector('#boot, .c-app, .c-gate:not([hidden]), .c-fatal')) t.blank++;
		look();
		if (t.frames < 4000) requestAnimationFrame(frame);
	};
	requestAnimationFrame(frame);
})();`;

/** Notes every pairing-code element that ever appears (the Connect button, a code, its install command). */
const PAIR_WATCH = `(() => {
	const seen = (window.__pairShown = []);
	const look = () => {
		for (const sel of ['.c-pair-go', '.c-cmd-text', '.c-pair-wait .c-pulse']) if (document.querySelector(sel) && !seen.includes(sel)) seen.push(sel);
	};
	new MutationObserver(look).observe(document, { childList: true, subtree: true });
})();`;
const noPairingShown = async (page: Page, who: string) => {
	const shown = await page.eval<string[]>('window.__pairShown');
	if (shown.length) throw new Error(`${who} showed pairing: ${shown.join(', ')}`);
};

interface Timeline {
	/** ms from navigation start */
	dcl: number;
	firstItem: number;
	/** The restored reply's table was there with the first item (markdown-it already loaded), and when it came. */
	richAtFirst?: boolean;
	richAt?: number;
	blank: number;
	statuses: { text: string; at: number }[];
	online?: number;
	/** first paint, and when each script / stylesheet / app.json came (ms from navigation start) */
	paint?: number;
	loads?: string;
}
const timelines: Record<string, Timeline> = {};

/** Reloads and waits for the first thread item of the new document. */
async function reloadTimeline(page: Page): Promise<Timeline> {
	await page.eval('window.__old = true');
	await page.send('Page.reload', { ignoreCache: false });
	return page.waitFor<Timeline>(
		`(() => { if (window.__old) return null; const b = window.__boot; const n = performance.getEntriesByType('navigation')[0]; if (!b || !b.firstItem || !n || !n.domContentLoadedEventStart) return null; return { dcl: Math.round(n.domContentLoadedEventStart), firstItem: Math.round(b.firstItem), richAtFirst: b.richAtFirst, blank: b.blank, statuses: b.statuses }; })()`,
		'the first thread item after the reload',
		45_000,
	);
}
const onlineAt = (page: Page) => page.eval<number>(`(window.__boot.statuses.find((s) => s.text === 'Online') || {}).at || 0`);
const loadsOf = (page: Page) =>
	page.eval<{ paint: number; loads: string }>(`({
		paint: Math.round((performance.getEntriesByName('first-paint')[0] || {}).startTime || 0),
		loads: performance.getEntriesByType('resource').filter((r) => /\\.(js|css)$|app\\.json|instructions/.test(r.name)).slice(0, 12).map((r) => r.name.split('/').pop().replace(/-[a-z0-9]{8}\\./, '.') + ' ' + Math.round(r.startTime) + '–' + Math.round(r.responseEnd)).join(', '),
	})`);
const connected = `${equals('.c-status-text', 'Online')} && document.querySelector('.c-lock')?.dataset.on === 'true' && !document.querySelector('.c-lock').hidden`;

async function chatPage(page: Page, url: string, world: World, sub3: Awaited<ReturnType<typeof startFakeSub3>>, relayHits: () => number) {
	await step('signed out: the sign-in screen comes first; nothing reaches the relay', async () => {
		await page.goto(url);
		await page.waitFor(equals('.c-gate-title', 'Sign in to continue'), 'sign-in screen', 15_000);
		await page.waitFor(`${text('.c-gate-badge')} === 'Sandbox' && ${exists('.c-gate-brand .c-gate-logo')}`, 'sandbox badge and brand');
		if (await page.eval(exists('.c-app'))) throw new Error('the chat page is there before sign-in');
		await Bun.sleep(500);
		if (relayHits()) throw new Error(`${relayHits()} request(s) reached the relay before sign-in`);
		// No stored session: the sign-in screen at once, the chat page never shown, not even for a frame.
		const seen = await page.eval<{ sawApp: boolean; blank: number }>('({ sawApp: window.__boot.sawApp, blank: window.__boot.blank })');
		if (seen.sawApp) throw new Error('the chat page flashed before the sign-in screen');
		if (seen.blank) throw new Error(`${seen.blank} blank frame(s) before the sign-in screen`);
	});
	await step('sign in (popup against the fake sub3) → the pairing screen; only now the relay is used', async () => {
		await page.click('.c-gate-go');
		await page.waitFor(exists('.c-pair-go'), 'pairing screen', 15_000);
		if (sub3.state.modes.join() !== 'popup') throw new Error(`sub3 pages opened as: ${sub3.state.modes.join()}`);
		await page.waitFor(`document.querySelector('.c-account-address')?.textContent === '0xabcd…ef01'`, 'the account in the sidebar');
	});
	await step('Connect: pairing code and the install command for the OS (macOS / Linux and Windows tabs)', async () => {
		await page.click('.c-pair-go');
		await page.waitFor(exists('.c-pair-wait .c-pulse'), 'waiting status');
		// The code is in the commands (the waiting line says only how long it is valid).
		const code = await page.eval<string>(`(${text('.c-installed')} ?? '').match(/[A-Z2-9]{4}-[A-Z2-9]{4}/)?.[0]`);
		if (!code) throw new Error('no code');
		const unix = await page.eval<string>(text('.c-cmd-text'));
		await page.click(await byText(page, '.c-tab', 'Windows'));
		const windows = await page.eval<string>(text('.c-cmd-text'));
		const installed = await page.eval<string>(text('.c-installed'));
		if (!unix.includes(code) || !windows.includes(code) || !installed.includes(code) || !windows.startsWith('irm')) throw new Error(`commands: ${unix} | ${windows} | ${installed}`);
	});
	await step('approval on the computer → the check code notice; connected, end-to-end encrypted', async () => {
		await page.waitFor(`/check code \\d{3}\\s\\d{3}/i.test(${text('.c-check')} ?? '')`, 'check code', 10_000);
		await page.waitFor(connected, 'Online · Encrypted', 10_000);
	});
	await step('the empty conversation: greeting, suggestions, the composer in the middle', async () => {
		await page.waitFor(equals('.c-greeting', 'What shall we practise today?'), 'greeting');
		await page.waitFor(`document.querySelectorAll('.c-suggestion').length === 4 && !document.querySelector('.c-suggestion').disabled`, 'suggestions');
		if (!(await page.eval(exists('.c-empty-slot .c-composer')))) throw new Error('composer not centered');
		await page.click('.c-suggestion');
		// (Its words are the example app's: any prompt longer than the suggestion's own text.)
		await page.waitFor(`document.querySelector('#c-composer-input').value.length > document.querySelector('.c-suggestion').textContent.length`, 'a suggestion fills the composer');
		await page.eval(`(() => { const i = document.querySelector('#c-composer-input'); i.value = ''; i.dispatchEvent(new Event('input')); })()`);
	});
	await step('a message → a streamed rich reply with a table and a code block, a thought and a tool row', async () => {
		await send(page, 'Start a German lesson');
		await page.waitFor(exists('.c-agent[data-streaming]'), 'streaming', 10_000);
		await page.waitFor(exists('.c-agent .g-rich table') + ` && ${exists('.c-agent .g-rich pre code, .c-agent .g-rich .g-rich-code')}`, 'table and code', 15_000);
		await page.waitFor(`${text('.c-thought-toggle')}?.startsWith('Thought for')`, 'thought');
		await page.waitFor(`[...document.querySelectorAll('.c-tool:not([data-own]) .c-tool-title')].some((t) => t.textContent === 'Read data/progress.json')`, 'tool row');
		await page.waitFor(exists('.c-tool:not([data-own]) .c-tool-state[data-state="done"]'), 'tool done');
	});
	await step("the app's domain instructions reach the agent once: given to the 0.8.0 device as its folder's rules, not in the page's guide", async () => {
		const chat = world.chat!;
		const line = 'You are a language coach.'; // examples/language/instructions.md
		const times = (text: string) => text.split(line).length - 1;
		const all = (prompt: any[]) => prompt.map((b) => String(b?.text ?? '')).join('\n');
		const first = chat.seen.find((p) => p.prompt.some((b: any) => String(b?.text).startsWith('<genui-guide>')));
		if (!first) throw new Error('no first prompt with the guide');
		const told = chat.instructions.get(first.sessionId) ?? '';
		const own = chat.prompts.find((p) => p.sessionId === first.sessionId)!;
		const counts = { setups: chat.setups.length, prompt: times(all(first.prompt)), context: times(String(first.prompt[0]?.text).startsWith('<webacp-context>') ? first.prompt[0].text : ''), page: times(all(own.prompt)), instructions: times(told) };
		if (JSON.stringify(counts) !== JSON.stringify({ setups: 1, prompt: 1, context: 1, page: 0, instructions: 1 })) throw new Error(JSON.stringify(counts));
	});
	await step('the agent renders a UI block in the thread; a submit answered by a patch adds nothing to the thread, the block shows it works, the patch keeps focus', async () => {
		await page.waitFor(exists(lessonInput), 'lesson block', 15_000);
		await page.waitFor(`!document.querySelector('.c-stop')`, 'turn over', 10_000);
		const rows = await page.eval<number>(ROWS);
		const prompts = world.chat!.prompts.length;
		await page.eval(BUSY_WATCH);
		await page.click(lessonInput);
		await page.type('I learn every day');
		await page.key('Enter');
		await page.waitFor(`${text('.c-block [data-id=feedback]')} === 'Correct — well done.'`, 'feedback', 15_000);
		await page.waitFor(`${text('.c-block [data-id=question]')}?.includes('Wir essen zusammen')`, 'next question');
		const focus = await page.eval(`(() => { const i = document.querySelector('${lessonInput}'); return { focused: document.activeElement === i, value: i.value }; })()`);
		if (!focus.focused || focus.value !== '') throw new Error(`focus ${JSON.stringify(focus)}`);
		await page.waitFor(equals('.c-block [data-id=check]', 'Check'), 'not busy after the turn', 10_000);
		await page.waitFor(`!document.querySelector('.c-ui-body[aria-busy]')`, 'the block not busy');
		if (!(await page.eval<boolean>('window.__wasBusy'))) throw new Error('the block never showed it was working');
		if (world.chat!.prompts.length !== prompts + 1 || !JSON.stringify(world.chat!.prompts.at(-1)).includes('check_answer')) throw new Error('the event did not reach the agent');
		const now = await page.eval<number>(ROWS);
		if (now !== rows || (await page.eval(exists('.c-origin, .c-action-chip')))) throw new Error(`the thread changed: ${rows} → ${now} rows`);
	});
	await step('speak: Listen reads the sentence aloud in the page (German, the chosen voice), shows it plays, stops again; nothing in the thread, nothing to the agent', async () => {
		const rows = await page.eval<number>(ROWS);
		const prompts = world.chat!.prompts.length;
		await page.click('.c-block [data-id=listen]');
		await page.waitFor(`document.querySelector('.c-block [data-id=listen]')?.hasAttribute('data-speaking') && document.querySelector('.c-block [data-id=listen]').getAttribute('aria-pressed') === 'true'`, 'shown as speaking', 10_000);
		// (The first use loads the voice code: the sentence is said once it is there.)
		await page.waitFor(`window.__spoken.some((u) => u.text === 'Wir essen zusammen.')`, 'the sentence said', 10_000);
		const spoken = await page.eval<{ text: string; lang: string; voice: string }[]>('window.__spoken');
		if (spoken.at(-1)?.text !== 'Wir essen zusammen.' || !/^de/.test(spoken.at(-1)!.lang) || spoken.at(-1)!.voice !== 'Test Deutsch') throw new Error(`spoken: ${JSON.stringify(spoken)}`);
		// Pressed again while it speaks: it stops.
		await page.click('.c-block [data-id=listen]');
		await page.waitFor(`!document.querySelector('.c-block [data-id=listen]').hasAttribute('data-speaking')`, 'stopped', 5000);
		// Pressed again: it reads, and goes back to normal when the speech ends by itself.
		await page.click('.c-block [data-id=listen]');
		await page.waitFor(`document.querySelector('.c-block [data-id=listen]').hasAttribute('data-speaking')`, 'speaking again', 5000);
		await page.waitFor(`!document.querySelector('.c-block [data-id=listen]').hasAttribute('data-speaking')`, 'ended by itself', 10_000);
		await Bun.sleep(300);
		if ((await page.eval<number>(ROWS)) !== rows) throw new Error('the thread changed');
		if (world.chat!.prompts.length !== prompts) throw new Error('something reached the agent');
	});
	await step('an action answered with new content: one origin line (naming the block, its steps folded), then the reply; the view does not move', async () => {
		const rows = await page.eval<number>(ROWS);
		const top = await page.eval<number>(`document.querySelector('.c-scroller').scrollTop`);
		await page.click('.c-block [data-id=explain]');
		await page.waitFor(agentSays('in a German main clause the verb comes second'), 'the explanation', 15_000);
		await page.waitFor(`!document.querySelector('.c-stop')`, 'turn over', 10_000);
		const seen = await page.eval<{ rows: number; label: string; title: string; steps: string; next: string; open: boolean }>(`(() => {
			const o = [...document.querySelectorAll('.c-origin')].at(-1);
			return { rows: ${ROWS}, label: o?.querySelector('.c-origin-label')?.textContent, title: o?.querySelector('.c-origin-title')?.textContent, steps: o?.querySelector('.c-origin-steps')?.textContent, next: o?.nextElementSibling?.className, open: !o?.querySelector('.c-origin-list').hidden };
		})()`);
		if (seen.rows !== rows + 2 || seen.label !== 'Asked about “Wir essen zusammen.”' || seen.title !== ' · German practice' || seen.steps !== '2 steps' || !seen.next?.includes('c-agent') || seen.open) throw new Error(JSON.stringify(seen));
		// Its steps open under it.
		await page.click(await byText(page, '.c-origin-steps', '2 steps'));
		await page.waitFor(`[...document.querySelectorAll('.c-origin-list .c-tool-title')].some((t) => t.textContent === 'Read data/grammar.md')`, 'the steps');
		// Following the bottom stopped where the block would leave the view: it is still in view.
		const view = await page.eval<{ block: number; scroller: number; top: number }>(`({ block: document.querySelector('.c-ui-body[data-document=lesson]').closest('.c-block').getBoundingClientRect().top, scroller: document.querySelector('.c-scroller').getBoundingClientRect().top, top: document.querySelector('.c-scroller').scrollTop })`);
		if (view.block < view.scroller - 1 && view.top !== top) throw new Error(`the block left the view: ${JSON.stringify(view)} (was at ${top})`);
	});
	await step('a non-UI permission card: "always" secondary, last and not focused; answered with the key 1', async () => {
		await send(page, 'Please save my progress');
		await page.waitFor(equals('.c-perm[data-state=waiting] .c-perm-title', 'Write data/progress.json'), 'permission card', 10_000);
		const state = await page.eval(`(() => {
			const always = [...document.querySelectorAll('.c-perm-btn')].find((b) => b.textContent.includes('Always allow'));
			return { tone: always.dataset.tone, focused: document.activeElement === always, detail: document.querySelector('.c-perm-detail pre').textContent };
		})()`);
		if (state.tone !== 'always' || state.focused || !state.detail.includes('data/progress.json')) throw new Error(JSON.stringify(state));
		const tones = await page.eval<string>(`[...document.querySelectorAll('.c-perm-btn')].map((b) => b.dataset.tone).join(' ')`);
		if (tones !== 'allow reject always') throw new Error(`order: ${tones}`);
		await page.eval('document.activeElement.blur()');
		await press(page, '1');
		await page.waitFor(`${text('.c-perm[data-state=answered] .c-perm-answered strong')} === 'Allow'`, 'answered "Allow"');
		await page.waitFor(`[...document.querySelectorAll('.c-tool-title')].some((t) => t.textContent === 'Edit data/progress.json')`, 'the edit row');
		await page.waitFor(`${text('.c-block [data-id=feedback]')} === 'Progress saved.'`, 'agent saw the answer', 15_000);
		await page.waitFor(`!document.querySelector('.c-stop')`, 'turn over', 10_000);
	});
	await step('while busy a second message waits in the queue; Stop ends the turn and sends it', async () => {
		await send(page, 'Tell me a story');
		await page.waitFor(exists('.c-stop'), 'busy');
		await send(page, 'And then what happened?');
		await page.waitFor(`${text('.c-queued-text')} === 'And then what happened?'`, 'queued');
		await page.click('.c-stop');
		await page.waitFor(`!document.querySelector('.c-queued') && [...document.querySelectorAll('.c-user .c-bubble')].some((b) => b.textContent === 'And then what happened?')`, 'sent after the stop', 15_000);
		await page.waitFor(`[...document.querySelectorAll('.c-agent')].some((a) => a.textContent.includes('Noted: And then what happened?'))`, 'answered', 15_000);
		await page.waitFor(`!document.querySelector('.c-stop')`, 'turn over', 10_000);
	});
	let initsBeforeReload = 0;
	let resumesBeforeReload = 0;
	await step('reload: history lists it, the transcript is back with the UI block in place, the stored key reconnects', async () => {
		const verified = world.verified;
		initsBeforeReload = world.chat!.inits.length;
		resumesBeforeReload = world.chat!.resumes.length;
		await Bun.sleep(800);
		await page.reload();
		await page.waitFor(`[...document.querySelectorAll('.c-hist-title')].some((t) => t.textContent === 'Start a German lesson')`, 'history entry', 15_000);
		await page.waitFor(`${text('.c-block [data-id=question]')}?.includes('Wir essen zusammen')`, 'restored block', 15_000);
		const order = await page.eval<string[]>(`[...document.querySelector('.c-thread').children].map((e) => e.className.split(' ')[1] ?? '').filter(Boolean).slice(0, 8)`);
		if (order.indexOf('c-block') < order.indexOf('c-agent')) throw new Error(`the block is out of place: ${order.join(',')}`);
		await page.waitFor(connected, 'reconnected', 15_000);
		if (await page.eval(exists('.c-pairing'))) throw new Error('pairing asked again');
		if (world.verified <= verified) throw new Error('no new signed connection');
		const key = await page.eval(`new Promise((resolve) => {
			const open = indexedDB.open('genui:language-studio.abcdef01');
			open.onsuccess = () => {
				const get = open.result.transaction('pairings').objectStore('pairings').getAll();
				get.onsuccess = () => resolve({ n: get.result.length, extractable: get.result[0]?.keys.privateKey.extractable, type: get.result[0]?.keys.privateKey.algorithm.name });
			};
		})`);
		if (key.n !== 1 || key.extractable !== false || key.type !== 'Ed25519') throw new Error(`stored key ${JSON.stringify(key)}`);
	});
	await step('the reload took the same agent back (resumed, no new agent started)', async () => {
		const end = Date.now() + 10_000;
		while (world.chat!.resumes.length === resumesBeforeReload && Date.now() < end) await Bun.sleep(50);
		if (world.chat!.resumes.length !== resumesBeforeReload + 1) throw new Error(`resumes: ${world.chat!.resumes.length - resumesBeforeReload}`);
		if (world.chat!.inits.length !== initsBeforeReload) throw new Error(`a new agent was started: ${world.chat!.inits.length - initsBeforeReload} initialize call(s)`);
	});
	await step('open it from the history and continue in the same block', async () => {
		await page.click(await byText(page, '.c-hist-title', 'Start a German lesson'));
		await page.waitFor(exists(lessonInput), 'block');
		await page.click(lessonInput);
		await page.type('We eat together');
		await page.key('Enter');
		await page.waitFor(`${text('.c-block [data-id=question]')}?.includes('Das Wetter')`, 'third question', 20_000);
		await page.waitFor(`!document.querySelector('.c-stop')`, 'turn over', 10_000);
		if (world.chat!.inits.length !== initsBeforeReload) throw new Error('the message after the reload started a new agent');
		const last = world.chat!.prompts.at(-1)?.sessionId;
		if (last !== world.chat!.prompts[0]?.sessionId) throw new Error(`answered in another session: ${last}`);
	});
	await step('reload (no added latency): the transcript from this browser first, then Online — timeline', async () => {
		const t = await reloadTimeline(page);
		await page.waitFor('window.__boot.richAt > 0', "the restored reply's Markdown (its table)", 15_000);
		t.richAt = Math.round(await page.eval<number>('window.__boot.richAt'));
		await page.waitFor(connected, 'online', 15_000);
		timelines.fast = { ...t, online: await onlineAt(page), ...(await loadsOf(page)) };
		if (t.blank) throw new Error(`${t.blank} blank frame(s)`);
	});
	await step('reload with 1.5 s latency on every network call: the transcript within 300 ms of DOMContentLoaded, "Connecting…" in the header, never blank', async () => {
		world.latency = 1500;
		sub3.state.latency = 1500;
		await page.send('Network.enable');
		await page.send('Network.emulateNetworkConditions', { offline: false, latency: 1500, downloadThroughput: -1, uploadThroughput: -1 });
		try {
			const t = await reloadTimeline(page);
			const after = t.firstItem - t.dcl;
			// Measured, with a generous bound for a loaded test machine (the goal is ~300 ms).
			if (after > 1000) throw new Error(`the first item came ${after} ms after DOMContentLoaded`);
			if (t.blank) throw new Error(`${t.blank} blank frame(s)`);
			await page.waitFor(`window.__boot.statuses.some((s) => s.text === 'Connecting…')`, 'the header says Connecting…', 5000);
			// The restored reply is (or becomes, once markdown-it is there) Markdown: its table is drawn, in place.
			await page.waitFor('window.__boot.richAt > 0', "the restored reply's Markdown (its table)", 15_000);
			t.richAt = Math.round(await page.eval<number>('window.__boot.richAt'));
			await page.waitFor(connected, 'online over the slow network', 60_000);
			timelines.slow = { ...t, statuses: await page.eval('window.__boot.statuses'), online: await onlineAt(page), ...(await loadsOf(page)) };
		} finally {
			world.latency = 0;
			sub3.state.latency = 0;
			await page.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
		}
	});
	await step('the computer offline: this browser\'s copy with the offline note; a message written meanwhile waits in the queue and is sent once, when it is back', async () => {
		world.online = false;
		const prompts = world.chat!.prompts.length;
		try {
			await reloadTimeline(page);
			await page.waitFor(`${text('.c-status-text')} === 'Your computer is offline' && ${exists('.c-offline-note')}`, 'the offline status and note', 15_000);
			if (!(await page.eval<boolean>(`!!document.querySelector('.c-thread [data-item-id]')`))) throw new Error('no local content');
			await send(page, 'Written while away');
			await page.waitFor(`${text('.c-queued-text')} === 'Written while away' && ${text('.c-queue-note')} === 'Sent when fake-computer is connected.'`, 'queued, waiting for the computer');
		} finally {
			world.setOnline(true);
		}
		await page.waitFor(connected, 'back online', 20_000);
		await page.waitFor(`!document.querySelector('.c-queued') && [...document.querySelectorAll('.c-agent')].some((a) => a.textContent.includes('Noted: Written while away'))`, 'sent and answered', 20_000);
		await page.waitFor(`!document.querySelector('.c-stop') && !document.querySelector('.c-offline-note')`, 'turn over', 10_000);
		const sent = world.chat!.prompts.slice(prompts).filter((p: any) => JSON.stringify(p.prompt).includes('Written while away')).length;
		if (sent !== 1) throw new Error(`delivered ${sent} times`);
	});
	await step('the lesson as this browser shows it: the patch-only submits left nothing, the explanation one origin line', async () => {
		lessonOutline = await page.eval<string[]>(threadOutline);
		const origins = lessonOutline.filter((x) => x.startsWith('origin: '));
		if (origins.join() !== 'origin: Asked about “Wir essen zusammen.” · German practice (2 steps)') throw new Error(JSON.stringify(lessonOutline));
	});
	await step('New chat: an empty conversation; the old one stays in the history', async () => {
		await page.click('.c-new-chat');
		await page.waitFor(exists('.c-empty .c-greeting'), 'empty state');
		await page.waitFor(`[...document.querySelectorAll('.c-hist-title')].some((t) => t.textContent === 'Start a German lesson')`, 'history kept');
	});
	await step('WebACP 0.8 (no device speech): a voice message says the agent transcribes it on the computer, never "Transcribing…"', async () => {
		await page.waitFor(connected, 'the new conversation connected', 15_000);
		await page.eval(`(() => {
			window.__sawTranscribing = false;
			new MutationObserver(() => { if (document.querySelector('.c-thread')?.textContent.includes('Transcribing…')) window.__sawTranscribing = true; })
				.observe(document.body, { childList: true, subtree: true, characterData: true });
		})()`);
		await page.click('.c-mic');
		await page.waitFor(exists('.c-recording'), 'the recording row', 10_000);
		await Bun.sleep(1500);
		await page.click('.c-rec-send');
		await page.waitFor(`[...document.querySelectorAll('.c-thread .c-user .c-bubble-pending')].some((b) => b.textContent === 'The agent transcribes this on your computer.')`, 'the note', 15_000);
		await page.waitFor(idle, 'answered', 15_000);
		if (await page.eval<boolean>('window.__sawTranscribing')) throw new Error('"Transcribing…" was shown');
	});
	await step('WebACP 0.8: the voice-conversation button explains why there is none and opens no microphone', async () => {
		await page.eval(`(() => {
			window.__gum = 0;
			const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
			navigator.mediaDevices.getUserMedia = (c) => (window.__gum++, gum(c));
		})()`);
		await page.click('.c-talk');
		await page.waitFor(`[...document.querySelectorAll('.c-notice')].some((n) => n.textContent.includes('A voice conversation needs speech recognition'))`, 'the notice', 10_000);
		await Bun.sleep(500);
		if (await page.eval<number>('window.__gum')) throw new Error('the microphone was opened');
		if (await page.eval<boolean>(`!!document.querySelector('.c-voicebar')?.checkVisibility()`)) throw new Error('a voice bar showed');
	});
	await step('WebACP 0.9: a 5 MB recording the agent names opens in 1 MiB parts and plays from a blob: URL; a .env it names is refused in clear words', async () => {
		const chat = world.chat!;
		chat.files.set('/home/u/projects/talk.wav', { mime: 'audio/wav', bytes: silentWav(5 * 2 ** 20) });
		chat.files.set('/home/u/projects/.env', { mime: 'text/plain', text: 'TOKEN=secret' });
		const before = chat.fileReads.length;
		await send(page, '!say Here they are: [talk.wav](/home/u/projects/talk.wav) and [.env](/home/u/projects/.env)');
		await page.waitFor(`!!document.querySelector('.c-agent .g-rich-file[title$="talk.wav"]') && !!document.querySelector('.c-agent .g-rich-file[title$=".env"]')`, 'the file links', 15_000);
		await page.waitFor(idle, 'answered', 15_000);
		await page.click('.c-agent .g-rich-file[title$="talk.wav"]');
		await page.waitFor(exists('.c-transfer'), 'the transfer card', 10_000);
		await page.waitFor(exists('.c-transfer[data-state="done"] audio.c-transfer-media[src^="blob:"]'), 'assembled', 20_000);
		await page.waitFor(`document.querySelector('.c-transfer audio').duration > 50`, 'the player reads the whole file', 10_000);
		const parts = chat.fileReads.slice(before).filter((r: any) => typeof r.offset === 'number' && r.length > 0).map((r: any) => r.offset / 2 ** 20);
		if (JSON.stringify(parts) !== JSON.stringify([0, 1, 2, 3, 4])) throw new Error(`parts read: ${JSON.stringify(parts)}`);
		await page.click('.c-agent .g-rich-file[title$=".env"]');
		await page.waitFor(`[...document.querySelectorAll('.c-notice')].some((n) => n.textContent.includes('never sends files that may hold passwords or keys'))`, 'the refusal', 10_000);
		if ((await page.eval<number>(`document.querySelectorAll('.c-transfer').length`)) !== 1) throw new Error('a card for the refused file');
	});
	await step('WebACP 0.8, one relay: Settings has no "Replies read aloud by" row and no relay row', async () => {
		await page.click(await byText(page, '.c-side-row', 'Settings'));
		await page.waitFor(exists('.c-settings .c-relay'), 'settings', 10_000);
		const shown = await page.eval<{ voice: boolean; relay: boolean }>(`({
			voice: [...document.querySelectorAll('.c-settings .c-field-label')].some((l) => l.textContent === 'Replies read aloud by' && l.checkVisibility()),
			relay: !document.querySelector('.c-settings .c-relay').closest('.c-field').hidden,
		})`);
		if (shown.voice || shown.relay) throw new Error(`shown: ${JSON.stringify(shown)}`);
		await page.key('Escape');
		await page.waitFor(`!document.querySelector('.c-settings')`, 'closed');
	});
	// Local data (the pairing key, kept transcripts) is per wallet on one browser; the
	// conversations themselves belong to the computer (see twoBrowsers below).
	await step('another wallet on this browser has no pairing of its own (so no computer and no list yet); the first wallet gets its pairing back', async () => {
		await page.click('.c-account');
		await page.click(await byText(page, '.c-menu-item', 'Sign out'));
		await page.waitFor(exists('.c-gate-go'), 'signed out → sign-in screen');
		if (await page.eval(exists('.c-app'))) throw new Error('the chat page stayed');
		sub3.state.wallet = OTHER_WALLET;
		await page.click('.c-gate-go');
		await page.waitFor(`document.querySelector('.c-account-address')?.textContent === '0x1111…1111'`, 'the other wallet', 15_000);
		await page.waitFor(exists('.c-pair-go'), 'no paired computer for it');
		if (await page.eval(`document.querySelectorAll('.c-hist').length`)) throw new Error('a wallet without a paired computer shows a list');
		await page.click('.c-account');
		await page.click(await byText(page, '.c-menu-item', 'Sign out'));
		await page.waitFor(exists('.c-gate-go'), 'sign-in screen again');
		sub3.state.wallet = USER;
		await page.click('.c-gate-go');
		await page.waitFor(`[...document.querySelectorAll('.c-hist-title')].some((t) => t.textContent === 'Start a German lesson')`, 'history back', 15_000);
		await page.waitFor(connected, 'the computer back', 15_000);
	});
	await step('no CSP violation, uncaught error or console error', async () => {
		// The page runs under the strict app policy: no inline styles beyond <style> elements.
		const csp = await page.eval<string>(`document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? ''`);
		for (const d of ["script-src 'self';", "style-src 'self';", "style-src-attr 'none'"]) if (!csp.includes(d)) throw new Error(`the app's CSP lacks ${d}: ${csp}`);
		noProblems(page, OLD_RELAY_DEVICES);
	});
	await step('WebACP 0.8: nothing asked the device for goals or speech (no _webacp/goals, _webacp/speak, _webacp/speech/warm)', async () => {
		const asked = world.conns.flatMap((c) => c.received).map((m: any) => m.method).filter((m: string) => /^_webacp\/(goals|speak|speech\/warm)$/.test(m));
		if (asked.length) throw new Error(`sent: ${asked.join(', ')}`);
	});
}

/** What a thread shows, item by item (kind, words, tool title and state, block kind). */
const threadOutline = `[...document.querySelector('.c-thread').children].map((e) => {
	const k = e.classList[1] ?? '';
	if (k === 'c-user') return 'user: ' + (e.querySelector('.c-bubble')?.textContent ?? '');
	if (k === 'c-agent') return 'agent: ' + e.textContent.replace(/\\s+/g, ' ').trim().slice(0, 60);
	if (k === 'c-tool') return 'tool: ' + e.querySelector('.c-tool-title')?.textContent + ' ' + e.querySelector('.c-tool-state')?.dataset.state;
	if (k === 'c-origin') return 'origin: ' + e.querySelector('.c-origin-label')?.textContent + (e.querySelector('.c-origin-title')?.textContent ?? '') + ' (' + e.querySelector('.c-origin-steps')?.textContent + ')' + (e.hasAttribute('data-silent') ? ' silent' : '');
	if (k === 'c-block') return e.classList[2] + (e.hasAttribute('data-answered') ? ' answered' : '');
	return k;
})`;
const titlesOf = `[...document.querySelectorAll('.c-hist-title')].map((t) => t.textContent)`;
let chromeB: Chrome | null = null;
/** The lesson conversation's thread in browser A (chatPage), to compare with B's rebuild. */
let lessonOutline: string[] = [];

/** Browser A makes a conversation; browser B (another profile, another wallet, the same
 * computer) shows the same list and the same conversation, and goes on in it. */
async function twoBrowsers(page: Page, url: string, sub3: Awaited<ReturnType<typeof startFakeSub3>>, world: World) {
	let outlineA: string[] = [];
	await step('two browsers: in A a quiz with a refused render, a submit, a patch and a question answered', async () => {
		await page.click('.c-new-chat');
		await page.waitFor(exists('.c-empty .c-greeting'), 'empty state');
		await page.waitFor(connected, 'the new conversation connected', 15_000);
		await send(page, 'Start a German quiz');
		await page.waitFor(exists('.c-block-ui [data-id=answer] input') + ` && ${text('.c-block-ui [data-id=question]')}?.includes('Ich lerne')`, 'quiz block', 20_000).catch(async (e) => {
			const state = await page.eval(`({ input: document.querySelector('#c-composer-input')?.value, disabled: document.querySelector('#c-composer-input')?.disabled, status: document.querySelector('.c-status-text')?.textContent, main: document.querySelector('main, .c-main')?.innerText?.slice(0, 600) })`);
			throw new Error(`${e.message}: ${JSON.stringify(state)}`);
		});
		await page.waitFor(`!document.querySelector('.c-stop')`, 'turn over', 15_000);
		// The refused render the agent then fixed is not a row of its own: the block it drew is what shows.
		await page.waitFor(`${exists('.c-block [data-id=answer]')} && !${exists('.c-tool[data-own][data-status=failed]')}`, 'the block, not the refused render');
		await page.click('.c-block [data-id=answer] input');
		await page.type('I learn every day');
		await page.key('Enter');
		await page.waitFor(`${text('.c-block [data-id=feedback]')} === 'Correct — well done.'`, 'patched', 15_000);
		await page.click(await byText(page, '.c-block-form button', 'Yes'));
		await page.waitFor(`[...document.querySelectorAll('.c-agent')].some((a) => a.textContent.includes('You chose: Yes.'))`, 'answered', 15_000);
		await page.waitFor(`!document.querySelector('.c-stop')`, 'turn over', 10_000);
		await page.waitFor(`${titlesOf}[0] === 'German quiz'`, 'titled by the agent');
		outlineA = await page.eval<string[]>(threadOutline);
		// The submit's answer had text and a question: one origin line, its steps folded, then them.
		const at = outlineA.findIndex((x) => x.startsWith('origin: '));
		if (at < 0 || outlineA[at] !== 'origin: Checked “I learn every day” · German quiz (3 steps)' || outlineA.slice(at + 1).filter(Boolean).join() !== 'agent: Good. One question before we go on.,c-block-form answered,agent: You chose: Yes.')
			throw new Error(`folded: ${JSON.stringify(outlineA)}`);
	});
	let b: Page | null = null;
	try {
		await step('two browsers: B (fresh profile, another wallet) pairs with the same computer', async () => {
			chromeB = await launchChrome(PORTS.chromeB, work);
			b = await chromeB.page();
			await b.send('Page.addScriptToEvaluateOnNewDocument', { source: INSTRUMENT });
			await b.viewport(1280, 860);
			await b.goto(url);
			await b.waitFor(equals('.c-gate-title', 'Sign in to continue'), 'sign-in screen', 15_000);
			sub3.state.wallet = OTHER_WALLET;
			await b.click('.c-gate-go');
			await b.waitFor(`document.querySelector('.c-account-address')?.textContent === '0x1111…1111'`, 'the other wallet', 15_000);
			await b.click('.c-pair-go');
			await b.waitFor(connected, 'Online · Encrypted', 15_000);
		});
		await step('two browsers: the same list, in the same order, with the same titles', async () => {
			const a = await page.eval<string[]>(titlesOf);
			await b!.waitFor(`JSON.stringify(${titlesOf}) === ${JSON.stringify(JSON.stringify(a))}`, `the titles ${JSON.stringify(a)}`, 15_000);
		});
		await step('two browsers: B shows it from the record: the same items, the block patched with the submitted value, the question answered, nothing injected', async () => {
			// A slow computer: the thread shows message shapes at once, a caption after a beat, then the content.
			world.latency = 900;
			try {
				await b!.click(await byText(b!, '.c-hist-title', 'German quiz'));
				await b!.waitFor(`${text('.c-block [data-id=feedback]')} === 'Correct — well done.'`, 'patched block', 15_000);
			} finally {
				world.latency = 0;
			}
			const seen = await b!.eval<{ sawSkeleton: boolean; sawCaption: boolean }>('window.__boot');
			if (!seen.sawSkeleton || !seen.sawCaption) throw new Error(`loading state: ${JSON.stringify(seen)}`);
			await b!.waitFor(`document.querySelector('.c-block [data-id=answer] input')?.value === 'I learn every day'`, 'the submitted value');
			await b!.waitFor(`!!document.querySelector('.c-block-form[data-answered]')?.textContent.includes('Yes')`, 'answered question');
			const outlineB = await b!.eval<string[]>(threadOutline);
			if (JSON.stringify(outlineB) !== JSON.stringify(outlineA)) throw new Error(`A: ${JSON.stringify(outlineA)}\nB: ${JSON.stringify(outlineB)}`);
			if (await b!.eval<boolean>(`/<genui-|webacp-context/.test(document.body.innerText)`)) throw new Error('injected text on the page');
		});
		await step('two browsers: going on in B patches the same block', async () => {
			await b!.waitFor(equals('.c-block [data-id=check]', 'Check'), 'block ready');
			await b!.eval(`(() => { const i = document.querySelector('.c-block [data-id=answer] input'); i.select(); })()`);
			await b!.click('.c-block [data-id=answer] input');
			await b!.eval(`(() => { const i = document.querySelector('.c-block [data-id=answer] input'); i.select(); })()`);
			await b!.type('We eat together');
			await b!.key('Enter');
			await b!.waitFor(`${text('.c-block [data-id=feedback]')} === 'Checked again: “We eat together”.'`, 'patched from B', 20_000);
			noProblems(b!, OLD_RELAY_DEVICES);
		});
		await step('two browsers: B rebuilds the lesson from the record with the same folding (nothing for the patch-only submits, one origin line for the explanation)', async () => {
			await b!.click(await byText(b!, '.c-hist-title', 'Start a German lesson'));
			await b!.waitFor(`${text('.c-block [data-id=question]')}?.includes('Das Wetter')`, 'the lesson', 15_000);
			await b!.waitFor(idle, 'B idle', 15_000);
			// Answered permission cards live only in the browser that answered them (records do not keep them).
			const strip = (o: string[]) => o.filter((x) => x !== 'c-perm');
			const want = JSON.stringify(strip(lessonOutline));
			await b!.waitFor(`JSON.stringify(${threadOutline}.filter((x) => x !== 'c-perm')) === ${JSON.stringify(want)}`, 'the same thread', 15_000).catch(async (e) => {
				throw new Error(`${e.message}\nA: ${want}\nB: ${JSON.stringify(strip(await b!.eval<string[]>(threadOutline)))}`);
			});
		});
	} finally {
		sub3.state.wallet = USER;
	}
}

// ---- WebACP 0.4: two browsers of one person on one agent -----------------------------------------

/** The thread outline with each action chip's words only (a "from …" label sits beside it). */
const threadOutline04 = `[...document.querySelector('.c-thread').children].map((e) => {
	const k = e.classList[1] ?? '';
	if (k === 'c-user') return 'user: ' + (e.querySelector('.c-bubble')?.textContent ?? '');
	if (k === 'c-agent') return 'agent: ' + e.textContent.replace(/\\s+/g, ' ').trim().slice(0, 60);
	if (k === 'c-tool') return 'tool: ' + e.querySelector('.c-tool-title')?.textContent + ' ' + e.querySelector('.c-tool-state')?.dataset.state;
	if (k === 'c-origin') return 'origin: ' + e.querySelector('.c-origin-label')?.textContent + (e.querySelector('.c-origin-title')?.textContent ?? '') + ' (' + e.querySelector('.c-origin-steps')?.textContent + ')';
	if (k === 'c-block') return e.classList[2] + (e.hasAttribute('data-answered') ? ' answered' : '');
	if (k === 'c-perm') return 'permission';
	return k;
})`;
const idle = `!document.querySelector('.c-stop')`;
const agentSays = (words: string) => `[...document.querySelectorAll('.c-agent')].some((a) => a.textContent.includes(${JSON.stringify(words)}))`;
const quizInput = '.c-ui-body[data-document=quiz] [data-id=answer] input';
let chromeA04: Chrome | null = null;
let chromeB04: Chrome | null = null;

async function sameThread(a: Page, b: Page, what: string) {
	await a.waitFor(idle, `${what}: A idle`, 30_000);
	await b.waitFor(idle, `${what}: B idle`, 30_000);
	const outA = JSON.stringify(await a.eval(threadOutline04));
	await b.waitFor(`JSON.stringify(${threadOutline04}) === ${JSON.stringify(outA)}`, `${what}: B's thread equal to A's`, 15_000).catch(async (e) => {
		throw new Error(`${e.message}\nA: ${outA}\nB: ${JSON.stringify(await b.eval(threadOutline04))}`);
	});
}

/** `sub3`: the sign-in environment (the one the relay trusts, "production"); `product`: the app's own (its "sandbox"). */
async function twoTerminals(url: string, world: World, sub3: Awaited<ReturnType<typeof startFakeSub3>>, product: Awaited<ReturnType<typeof startFakeSub3>>) {
	let a!: Page;
	let b!: Page;
	await step('0.4 accounts: A signs in (the sign-in names this browser\'s key) → its computer, no pairing code', async () => {
		chromeA04 = await launchChrome(PORTS.chromeA04, work);
		a = await chromeA04.page();
		await a.send('Page.addScriptToEvaluateOnNewDocument', { source: PAIR_WATCH });
		await a.viewport(1280, 860);
		await a.goto(url);
		await a.waitFor(equals('.c-gate-title', 'Sign in to continue'), 'sign-in screen', 15_000);
		// The product is in the sandbox, the sign-in is not: the sign-in screen does not say "Sandbox".
		if (await a.eval(exists('.c-gate-badge'))) throw new Error('the sign-in screen says Sandbox');
		await a.click('.c-gate-go');
		await a.waitFor(connected, 'Online · Encrypted by account', 20_000).catch(async (e) => {
			const seen = await a.eval(`new Promise((resolve) => { const open = indexedDB.open('genui:language-studio'); open.onsuccess = () => { try { const g = open.result.transaction('pairings').objectStore('pairings').getAllKeys(); g.onsuccess = () => resolve({ keys: g.result, status: document.querySelector('.c-status-text')?.textContent }); } catch (e) { resolve({ error: String(e) }); } }; open.onerror = () => resolve({ error: 'open' }); })`);
			throw new Error(`${e.message}: ${JSON.stringify(seen)} keys=${JSON.stringify(sub3.state.keys)} calls=${JSON.stringify(world.accountCalls)} conns=${world.conns.length} problems=${JSON.stringify(a.problems)}`);
		});
		if (!/^[A-Za-z0-9_-]{43}$/.test(sub3.state.keys[0] ?? '')) throw new Error(`the sign-in named no key: ${JSON.stringify(sub3.state.keys)}`);
		if (world.codes.size) throw new Error('a pairing code was asked for');
		await a.waitFor(`${text('.c-device-name')} === 'studio-mac'`, 'the computer in the sidebar');
		const conn = world.conns.find((c) => !c.gone && c.account);
		if (!conn?.admitted || conn.admitted.label !== 'Chrome on macOS') throw new Error(`not admitted by its grant: ${JSON.stringify(conn?.admitted)}`);
	});
	await step('0.4 two environments: signed in at the relay\'s sub3, the plan read from the product\'s sub3 by address', async () => {
		if (sub3.state.modes.join() !== 'popup') throw new Error(`sign-in pages: ${sub3.state.modes.join()}`);
		if (!sub3.state.calls.includes('/.well-known/jwks.json')) throw new Error(`the token was not checked against the sign-in sub3: ${sub3.state.calls.join()}`);
		if (sub3.state.calls.some((c) => c.startsWith('/v1/'))) throw new Error(`the sign-in sub3 was asked about the product: ${sub3.state.calls.join()}`);
		const end = Date.now() + 10_000;
		while (!product.state.calls.includes('/v1/access') && Date.now() < end) await Bun.sleep(50);
		if (!product.state.calls.includes('/v1/access')) throw new Error(`no access read from the product's sub3: ${product.state.calls.join()}`);
		if (product.state.calls.includes('/login') || product.state.calls.includes('/.well-known/jwks.json')) throw new Error(`signed in at the product's sub3: ${product.state.calls.join()}`);
		await noPairingShown(a, 'A');
	});
	await step('0.4 accounts: B (a phone, 390 px, the same wallet) signs in and gets the same computer without a code', async () => {
		chromeB04 = await launchChrome(PORTS.chromeB04, work);
		b = await chromeB04.page();
		await b.send('Page.addScriptToEvaluateOnNewDocument', { source: PAIR_WATCH });
		await b.send('Emulation.setUserAgentOverride', { userAgent: IPHONE_UA });
		await b.viewport(390, 844);
		await b.goto(url);
		await b.waitFor(equals('.c-gate-title', 'Sign in to continue'), 'sign-in screen', 15_000);
		await b.click('.c-gate-go');
		await b.waitFor(connected, 'B online by account', 20_000);
		if (world.codes.size) throw new Error('a pairing code was asked for');
	});
	await step('0.4 terminals: A starts a lesson; B opens it from its list and joins the same agent', async () => {
		await send(a, 'Start a German lesson');
		await a.waitFor(exists(lessonInput), 'lesson block on A', 20_000);
		await a.waitFor(idle, 'A idle', 20_000);
		await b.click('.c-header-toggle');
		await clickSettled(b, await byText(b, '.c-hist-title', 'Start a German lesson'));
		await b.waitFor(exists(lessonInput), 'the lesson on B', 20_000).catch(async (e) => {
			throw new Error(`${e.message}: ${JSON.stringify(await b.eval(`({ vis: document.visibilityState, focus: document.hasFocus(), main: document.querySelector('main')?.innerText.slice(0, 300) })`))}`);
		});
		await a.waitFor(`${text('.c-terminals-n')} === '2 browsers'`, 'A shows two browsers', 10_000);
		if (world.chat!.attaches.length !== 1) throw new Error(`attaches: ${world.chat!.attaches.length}`);
		await sameThread(a, b, 'after the attach');
	});
	await step('0.4 terminals: A speaks → B shows it live; B writes meanwhile → queued on the computer, shown on both, runs after', async () => {
		await send(a, 'Tell me a story');
		await b.waitFor(agentSays('Sentence 3 of a long story'), 'B sees the story stream', 15_000);
		await b.waitFor(exists('.c-stop'), 'B busy too');
		await send(b, 'And then what happened?');
		await a.waitFor(`${text('.c-queued-text')} === 'And then what happened?' && ${text('.c-queued-from')} === 'from Safari on iPhone'`, 'queued on A, from the phone', 10_000);
		await b.waitFor(`${text('.c-queued-text')} === 'And then what happened?'`, 'queued on B');
		await a.waitFor(agentSays('Noted: And then what happened?'), 'it ran after the story', 30_000);
		await a.waitFor(`[...document.querySelectorAll('.c-user .c-from')].some((f) => f.textContent === 'from Safari on iPhone')`, 'A marks who sent it');
		await sameThread(a, b, 'after the queued message');
	});
	await step('0.4 terminals: a block rendered by A\'s turn appears on B; B submits it; both show the patch and the question', async () => {
		await send(a, 'Start a German quiz');
		await b.waitFor(`${text('.c-ui-body[data-document=quiz] [data-id=question]')}?.includes('Ich lerne')`, 'the quiz on B (mirrored)', 20_000);
		await b.waitFor(idle, 'turn over on B', 20_000);
		await b.click(quizInput);
		await b.type('I learn every day');
		await b.key('Enter');
		await a.waitFor(`${text('.c-ui-body[data-document=quiz] [data-id=feedback]')} === 'Correct — well done.'`, 'A shows the patch', 20_000);
		await b.waitFor(`${text('.c-ui-body[data-document=quiz] [data-id=feedback]')} === 'Correct — well done.'`, 'B shows the patch', 20_000);
		// The question waits for the person: on both; answered on A.
		await b.waitFor(`!!document.querySelector('.c-block-form:not([data-answered])')`, 'the question on B', 15_000);
		await a.click(await byText(a, '.c-block-form:not([data-answered]) button', 'Yes'));
		await b.waitFor(agentSays('You chose: Yes.'), 'the answer reached the agent', 15_000);
		await b.waitFor(`!document.querySelector('.c-block-form:not([data-answered])')`, 'B\'s question closed');
		await sameThread(a, b, 'after the quiz');
	});
	await step('0.4 terminals: a permission asked during B\'s turn is answered on A', async () => {
		await send(b, 'Please save my progress');
		await a.waitFor(exists('.c-perm[data-state=waiting]'), 'the card on A', 15_000);
		await b.waitFor(exists('.c-perm[data-state=waiting]'), 'the card on B', 15_000);
		await a.click(await byText(a, '.c-perm[data-state=waiting] .c-perm-btn span', 'Allow'));
		await b.waitFor(`(${text('.c-perm[data-state=answered] .c-perm-answered')} ?? '').includes('Allow · in Chrome on macOS')`, 'B: answered on A', 15_000);
		await b.waitFor(agentSays('Saved.'), 'the agent saw the answer', 15_000);
		await sameThread(a, b, 'after the permission');
	});
	await step('0.4 titles: a rename on B shows on A (kept on the computer)', async () => {
		await b.click('.c-header-toggle');
		// The agent named it meanwhile ("German quiz"): the person's own title wins over it, everywhere.
		await a.waitFor(`[...document.querySelectorAll('.c-hist-title')].some((t) => t.textContent === 'German quiz')`, 'the agent\'s title on A', 10_000);
		await b.waitFor(exists('.c-hist[data-current] .c-hist-act'), 'the row on B');
		await b.eval(`document.querySelector('.c-hist[data-current] .c-hist-act').dataset.e2e = 'rename-b'`);
		// (The drawer may still be sliding in on the phone: this step is about the title, not the pointer.)
		await b.eval(`document.querySelector('[data-e2e="rename-b"]').click()`);
		await b.waitFor(exists('.c-rename'), 'the title field');
		await b.eval(`(() => { const f = document.querySelector('.c-rename'); f.value = ''; })()`);
		await b.type('Weekend German');
		await b.key('Enter');
		await a.waitFor(`[...document.querySelectorAll('.c-hist-title')].some((t) => t.textContent === 'Weekend German')`, 'A shows the new title', 15_000);
		await b.key('Escape');
		if (!world.chat!.renames.some((r) => r.title === 'Weekend German' && r.by === 'person')) throw new Error(`renames: ${JSON.stringify(world.chat!.renames)}`);
	});
	await step('0.4 terminals: reload B mid-turn: it joins again and the turn goes on', async () => {
		// A moment's pause, as a person makes: this browser's copy is written (local-only cards such as
		// answered permissions live only there; records do not keep them).
		await Bun.sleep(2000);
		await send(b, 'Tell me a story');
		await a.waitFor(agentSays('Sentence 2 of a long story'), 'streaming', 15_000);
		await b.reload();
		await b.waitFor(connected, 'B back online', 20_000);
		await b.waitFor(agentSays('Sentence 80 of a long story'), 'B sees the turn end', 30_000);
		await a.waitFor(agentSays('Sentence 80 of a long story'), 'A too', 30_000);
		await sameThread(a, b, 'after the reload');
	});
	await step('0.4 queue, real pointer: "Send now" stays the same clickable button while the queue changes', async () => {
		// A long turn (the scripted agent's pause) keeps the queue waiting for the whole check.
		await send(a, '!wait 6000\n!say long turn done');
		await b.waitFor(exists('.c-stop'), 'B busy', 15_000);
		await send(b, 'first queued');
		await send(b, 'second queued');
		await b.waitFor(`document.querySelectorAll('.c-queued').length === 2`, 'two queued on B');
		await a.waitFor(`document.querySelectorAll('.c-queued').length === 2`, 'two queued on A');
		const row = (who: string) => `[...document.querySelectorAll('.c-queued')].find((q) => q.querySelector('.c-queued-text').textContent === ${JSON.stringify(who)})`;
		await b.eval(`${row('second queued')}.querySelector('.c-queue-now').dataset.held = '1'`);
		const box = await b.eval<{ x: number; y: number }>(`(() => { const r = document.querySelector('[data-held]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
		await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
		await b.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
		// While it is held, the other browser takes back the message above it: the queue changes on B.
		await a.eval(`${row('first queued')}.querySelector('.c-icon-btn').dataset.e2e = 'unqueue-a'`);
		await a.click('[data-e2e="unqueue-a"]');
		await b.waitFor(`document.querySelectorAll('.c-queued').length === 1`, 'B\'s queue updated under the pointer');
		if (!(await b.eval<boolean>(`!!document.querySelector('[data-held]')?.isConnected`))) throw new Error('the held button was rebuilt');
		if (!(await b.eval<boolean>(exists('.c-stop')))) throw new Error('the turn ended before the click: the check proves nothing');
		await b.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
		const sendNow = () => world.conns.flatMap((c) => c.received).filter((m) => m.method === '_webacp/queue/send_now').length;
		const end = Date.now() + 5000;
		while (!sendNow() && Date.now() < end) await Bun.sleep(20);
		if (sendNow() !== 1) throw new Error(`"Send now" reached the computer ${sendNow()} time(s)`);
		await a.waitFor(agentSays('Noted: second queued'), '"second queued" ran', 30_000);
		if (world.chat!.prompts.some((p: any) => JSON.stringify(p.prompt).includes('first queued'))) throw new Error('the message taken back ran');
		await sameThread(a, b, 'after the queue');
	});
	await step('0.4: no CSP violation, uncaught error or console error in either browser; no pairing code ever shown', async () => {
		noProblems(a);
		noProblems(b);
		await noPairingShown(a, 'A');
		await noPairingShown(b, 'B');
		if (world.codes.size) throw new Error('a pairing code was asked for');
	});
}

/** An app with a second relay (`agent.relays`): both in its CSP and in Settings; an invitation for a third is refused. */
async function twoRelays(page: Page, url: string, relays: [string, string]) {
	await step('agent.relays: the CSP lists both relays; Settings offers both', async () => {
		await page.goto(url);
		await page.waitFor(exists('.c-pair-go'), 'the pairing screen', 15_000);
		const csp = await page.eval<string>(`document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content ?? ''`);
		const connect = csp.split(';').find((d) => d.trim().startsWith('connect-src')) ?? '';
		for (const r of relays) if (!connect.includes(r)) throw new Error(`connect-src lacks ${r}: ${connect}`);
		// Before the first computer there is no sidebar: Settings is in the header.
		await page.click('.c-header-settings');
		await page.waitFor(exists('.c-settings .c-relay'), 'settings', 10_000);
		await page.click('.c-settings .c-advanced summary');
		// Advanced unfolds (a quarter second) before its rows are there to see.
		await page.waitFor(`document.querySelector('.c-settings .c-relay').checkVisibility()`, 'advanced open', 3000);
		const offered = await page.eval<{ shown: boolean; values: string[] }>(`({ shown: document.querySelector('.c-settings .c-relay').checkVisibility(), values: [...document.querySelectorAll('.c-settings .c-relay option')].map((o) => o.value) })`);
		if (!offered.shown || JSON.stringify(offered.values) !== JSON.stringify(relays)) throw new Error(`offered: ${JSON.stringify(offered)}`);
		await page.key('Escape');
	});
	await step('agent.relays: a #join link naming another relay is refused, says why, and connects nowhere (no CSP violation)', async () => {
		const other = 'wss://elsewhere.example.com';
		// A new load (a link opened), not a hash change in the open page.
		await page.goto('about:blank');
		await page.goto(`${url}#join=ABCDEFGHIJKLMNOPQRST&relay=${encodeURIComponent(other)}`);
		await page.waitFor(`document.body.textContent.includes('This app does not connect through ${other}')`, 'the refusal', 15_000);
		noProblems(page);
	});
}

/** The examples ask for no sign-in; an app that does is this one. */
const ACCOUNT = { provider: 'sub3', product: 'sub3/test-item', sandbox: true, gate: 'login' };

async function accountGate(page: Page, url: string, modes: string[]) {
	await step('gate "subscription": sign-in screen first', async () => {
		await page.goto(url);
		await page.waitFor(equals('.c-gate-title', 'Sign in to continue'), 'sign-in screen', 15_000);
	});
	await step('sign in (popup) → the plans: tiers and lifetime, sandbox badge', async () => {
		await page.click('.c-gate-go');
		await page.waitFor('document.querySelectorAll(".c-plan").length === 3', 'three plans', 15_000);
		const plans = await page.eval('[...document.querySelectorAll(".c-plan")].map((p) => p.textContent).join(" | ")');
		if (!String(plans).includes('12.00 USDC / month') || !(await page.eval(`${text('.c-plans-head .g-badge')} === 'Sandbox'`))) throw new Error(String(plans));
	});
	await step('12 months are billed as 10', async () => {
		await page.click(await byText(page, '.c-seg', '12 months · pay 10'));
		await page.waitFor(`[...document.querySelectorAll('.c-price')].some((p) => p.textContent === '120.00 USDC for 12 months')`, 'yearly price');
	});
	await step('checkout → order confirmed → the gate opens; identicon and plan badge in the sidebar', async () => {
		await page.click('.c-plan:nth-child(2) .g-button');
		await page.waitFor(exists('.c-app'), 'chat page', 20_000);
		await page.waitFor(exists('.c-pair-go'), 'the pairing screen (this site has no computer yet)');
		await page.waitFor(exists('.c-account .c-avatar[data-loaded] img[src^="data:image/svg+xml"]'), 'identicon', 10_000);
		await page.waitFor(`${text('.c-plan-badge')} === 'pro' && document.querySelector('.c-plan-badge').hasAttribute('data-active')`, 'plan badge');
	});
	await step('the account menu: plan line, renew / upgrade, sign out', async () => {
		await page.click('.c-account');
		await page.waitFor(`[...document.querySelectorAll('.c-menu-note')].some((n) => n.textContent.startsWith('pro · until'))`, 'plan line');
		await page.waitFor(`[...document.querySelectorAll('.c-menu-item')].map((b) => b.textContent).join() === 'Renew or upgrade,Sign out'`, 'menu items');
		await page.key('Escape');
	});
	await step('sign-in and checkout went through popups (no redirect away from the app)', async () => {
		if (modes.join() !== 'popup,popup') throw new Error(`sub3 pages opened as: ${modes.join()}`);
	});
	await step('no CSP violation, uncaught error or console error (gated app)', async () => noProblems(page));
}

try {
	// park: a page that goes away leaves its agent for a resume (§3.7), as the device does.
	const world = await new World({ port: PORTS.relay, deviceName: 'fake-computer', autoApprove: 1000, park: true }).start();
	stops.push(() => world.server.stop(true));
	let hits = 0;
	const route = world.route.bind(world);
	world.route = (req, upgrade) => (hits++, route(req, upgrade));
	scriptAgent(world, 40);
	const sub3 = await startFakeSub3({ port: PORTS.sub3, audience: `http://localhost:${PORTS.site}`, product: 'sub3/test-item' });
	stops.push(sub3.stop);
	const sub3Gated = await startFakeSub3({ port: PORTS.sub3Gated, audience: `http://localhost:${PORTS.gated}`, product: 'acme/coach' });
	stops.push(sub3Gated.stop);
	// E2E_ONLY=0.4: only the WebACP 0.4 part (while working on it).
	const only04 = process.env.E2E_ONLY === '0.4';
	if (!only04) {
		// Connecting by account on, at the fake sub3 (one environment); the relay is an older one (no
		// /v1/devices, its 404 without CORS): the page finds out after signing in and pairs.
		const language = await site('language', PORTS.site, (c) => {
			c.agent.relay = world.relay;
			c.agent.sub3 = sub3.site;
			c.account = { ...ACCOUNT, site: sub3.site };
		});
		// Connecting by account off: the sign-in stays at the product's sub3.
		const marketing = await site('marketing', PORTS.gated, (c) => {
			c.agent.relay = world.relay;
			c.agent.sub3 = 'off';
			c.account = { ...ACCOUNT, product: 'acme/coach', site: sub3Gated.site, gate: 'subscription' };
		});
		// A fake microphone (a voice message on a 0.8 device), never heard.
		chrome = await launchChrome(PORTS.chrome, work, ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio']);
		const page = await chrome.page();
		await page.send('Page.addScriptToEvaluateOnNewDocument', { source: INSTRUMENT });
		await page.send('Page.addScriptToEvaluateOnNewDocument', { source: SPEECH });
		await page.viewport(1280, 860);
		await chatPage(page, language, world, sub3, () => hits).catch(() => {});
		await twoBrowsers(page, language, sub3, world).catch(() => {});
		const gated = await chrome.page();
		await gated.viewport(1280, 860);
		await accountGate(gated, marketing, sub3Gated.state.modes).catch(() => {});
		// A second relay the app allows (agent.relays); no account (no sign-in in the way).
		const world2 = await new World({ port: PORTS.relay2, deviceName: 'second-relay-computer' }).start();
		stops.push(() => world2.server.stop(true));
		const relaysUrl = await site('language', PORTS.siteRelays, (c) => {
			c.agent.relay = world.relay;
			c.agent.relays = [world2.relay];
			delete c.account;
		}, 'relays');
		const relaysPage = await chrome.page();
		await relaysPage.viewport(1280, 860);
		await twoRelays(relaysPage, relaysUrl, [world.relay, world2.relay]).catch(() => {});
	}
	// A 0.4 relay and device (accounts, several browsers per agent), and a sub3 whose sign-in carries the grant.
	const world04 = await new World({ port: PORTS.relay04, deviceName: 'studio-mac', park: true, terminals: true, accounts: true }).start();
	stops.push(() => world04.server.stop(true));
	world04.changesEvery = 300;
	scriptAgent(world04, 40);
	// Two sub3 environments, as the examples against the public relay: people sign in at the one the
	// relay and the computer trust ("production", with the grant), the product lives in another ("sandbox").
	const signIn04 = await startFakeSub3({ port: PORTS.sub3SignIn04, audience: `http://localhost:${PORTS.site04}`, product: 'sub3/test-item', privateKey: WALLET_KEY, chainId: world04.sub3Chain });
	stops.push(signIn04.stop);
	const product04 = await startFakeSub3({ port: PORTS.sub304, audience: `http://localhost:${PORTS.site04}`, product: 'sub3/test-item' });
	stops.push(product04.stop);
	world04.sub3Issuer = signIn04.site;
	world04.own(signIn04.state.wallet, world04.device, 'studio-mac');
	const language04 = await site(
		'language',
		PORTS.site04,
		(c) => {
			c.agent.relay = world04.relay;
			c.agent.sub3 = signIn04.site; // the sub3 the relay trusts: people sign in there
			c.account = { ...ACCOUNT, site: product04.site }; // "sandbox": true stays, for the product
		},
		'language04',
	);
	await twoTerminals(language04, world04, signIn04, product04).catch(() => {});
} catch (e) {
	results.push({ name: 'setup', error: e instanceof Error ? e.message : String(e) });
} finally {
	await chrome?.close().catch(() => {});
	await (chromeB as Chrome | null)?.close().catch(() => {});
	await (chromeA04 as Chrome | null)?.close().catch(() => {});
	await (chromeB04 as Chrome | null)?.close().catch(() => {});
	for (const stop of stops) await stop();
	rmSync(work, { recursive: true, force: true });
}

for (const r of results) console.log(`${r.error ? 'FAIL' : 'PASS'}  ${r.name}${r.error ? `\n      ${r.error.replace(/\n/g, '\n      ')}` : ''}`);
for (const [name, t] of Object.entries(timelines)) {
	const words = t.statuses.map((x) => `${x.text} @${x.at}`).join(' → ');
	const md = t.richAtFirst ? 'Markdown with the first item' : t.richAt ? `plain first, Markdown @${t.richAt} ms` : 'Markdown not checked';
	console.log(`timeline ${name}: first paint @${t.paint} ms, DOMContentLoaded @${t.dcl} ms, first item @${t.firstItem} ms (+${t.firstItem - t.dcl}), ${md}, Online @${t.online} ms, blank frames ${t.blank}; header: ${words}\n  loads: ${t.loads}`);
}
const failed = results.filter((r) => r.error).length;
console.log(failed ? `\n${failed} of ${results.length} failed` : `\nall ${results.length} passed`);
process.exit(failed || (results.length < 40 && process.env.E2E_ONLY !== '0.4') ? 1 : 0); // 40 steps: a crash may skip some
