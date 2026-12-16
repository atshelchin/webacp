// The forma 3D modeling engine (https://github.com/wrong-nebula/forma,
// GPL-3.0). In the browser it runs inside a sandboxed opaque-origin iframe on
// preview.webacp.dev/forma/ so third-party CDN code never executes inside
// webacp.dev's paired origin. Not bundled with the page: loaded on demand.

export const FORMA_VERSION = '0.4.5';
const BASE = `https://cdn.jsdelivr.net/npm/forma-3d@${FORMA_VERSION}`;

type Observation = { ok: boolean; text?: string; warnings?: string[]; parts?: Record<string, Record<string, unknown>>; diff?: string };

// ---- Isolated preview.webacp.dev/forma/ bridge (browser) --------------------

type Bridge = { call<T>(payload: Record<string, unknown>): Promise<T> };
let bridge: Promise<Bridge> | null = null;

function openBridge(): Promise<Bridge> {
	bridge ??= (async () => {
		const { PREVIEW_ORIGIN } = await import('../../files/preview.ts');
		return await new Promise<Bridge>((resolve, reject) => {
			const frame = document.createElement('iframe');
			frame.setAttribute('sandbox', 'allow-scripts');
			frame.setAttribute('referrerpolicy', 'no-referrer');
			frame.style.display = 'none';
			frame.title = 'Forma 3D engine';
			frame.src = `${PREVIEW_ORIGIN}/forma/`;

			let settled = false;
			const timer = setTimeout(() => {
				if (settled) return;
				settled = true;
				window.removeEventListener('message', onReady);
				frame.remove();
				bridge = null;
				reject(new Error('Forma 3D runner did not respond'));
			}, 15_000);

			const onReady = (event: MessageEvent) => {
				if (event.source !== frame.contentWindow || event.origin !== 'null' || event.data?.type !== 'webacp/forma-ready') return;
				settled = true;
				clearTimeout(timer);
				window.removeEventListener('message', onReady);

				const channel = new MessageChannel();
				const port = channel.port1;
				let nextId = 1;
				const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
				port.onmessage = (e) => {
					const msg = e.data;
					const waiter = msg && pending.get(msg.id);
					if (!waiter) return;
					pending.delete(msg.id);
					if (msg.ok) waiter.resolve(msg.result);
					else waiter.reject(new Error(msg.error || 'Forma 3D failed'));
				};
				frame.contentWindow?.postMessage({ type: 'webacp/forma-init' }, '*', [channel.port2]);
				resolve({
					call<T>(payload: Record<string, unknown>): Promise<T> {
						return new Promise<T>((res, rej) => {
							const id = nextId++;
							pending.set(id, { resolve: res, reject: rej });
							port.postMessage({ id, ...payload });
						});
					}
				});
			};
			window.addEventListener('message', onReady);
			document.body.appendChild(frame);
		});
	})().catch((error) => {
		bridge = null;
		throw error;
	});
	return bridge;
}

// ---- Direct loader (non-DOM unit tests) -------------------------------------

let engine: Promise<any> | null = null;

async function loadDirect() {
	engine ??= (async () => {
		const forma: any = await import(/* @vite-ignore */ `${BASE}/lib/edge.mjs`);
		return forma.loadForma(fetch(`${BASE}/wasm/forma.wasm`));
	})().catch((error) => {
		engine = null;
		throw error;
	});
	return engine;
}

/** Evaluate Forma-Pipe code: the observation, and the .glb when it worked. */
export async function buildModel(code: string, opts: { scene?: boolean; unit?: string } = {}): Promise<{ observation: Observation; glb: Uint8Array | null }> {
	if (typeof document !== 'undefined') {
		const b = await openBridge();
		const res = await b.call<{ observation: Observation; glb: ArrayBuffer | null }>({ op: 'build', code, opts });
		return { observation: res.observation, glb: res.glb ? new Uint8Array(res.glb) : null };
	}
	const forma = await loadDirect();
	const session = forma.createSession();
	try {
		let observation: Observation;
		try {
			observation = session.eval(code, { strict: true, ...(opts.unit ? { unit: opts.unit } : {}) });
		} catch (error) {
			// The browser build throws where the CLI reports {ok: false, error}: the same text either way.
			return { observation: { ok: false, text: error instanceof Error ? error.message : String(error) }, glb: null };
		}
		if (!observation.ok) return { observation, glb: null };
		const glb: Uint8Array = opts.scene ? session.exportSceneBytes('glb') : session.exportBytes('glb');
		return { observation, glb };
	} finally {
		session.free();
	}
}

export function toBase64(bytes: Uint8Array): string {
	let text = '';
	for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	return btoa(text);
}

/** The Forma-Pipe language reference (or one topic: deform, curves, uv, remesh, scene). */
export async function formaSpec(topic?: string): Promise<string> {
	if (typeof document !== 'undefined') {
		const b = await openBridge();
		return b.call<string>({ op: 'spec', topic });
	}
	const forma = await loadDirect();
	return topic ? forma.specTopic(topic) : forma.spec({ dialect: 'pipe' });
}
