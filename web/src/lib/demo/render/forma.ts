// The forma 3D modeling engine (https://github.com/wrong-nebula/forma,
// GPL-3.0), run in the browser from jsDelivr when a model is asked for: an
// agent sends Forma-Pipe code, the page builds the mesh, checks it, and
// shows it. Nothing runs on the computer and no file travels. Not bundled
// with the page: loaded at run time, only when used.

export const FORMA_VERSION = '0.4.5';
const BASE = `https://cdn.jsdelivr.net/npm/forma-3d@${FORMA_VERSION}`;

type Observation = { ok: boolean; text?: string; warnings?: string[]; parts?: Record<string, Record<string, unknown>>; diff?: string };

let engine: Promise<any> | null = null;

async function load() {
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
	const forma = await load();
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
	const forma = await load();
	return topic ? forma.specTopic(topic) : forma.spec({ dialect: 'pipe' });
}
