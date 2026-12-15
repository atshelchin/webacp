// call-room.ts's page: the app's microphone in its call mode (openBrowserMic with `pcm`: the
// browser's echo cancelling, 16 kHz samples, no VAD here) and the call's player (PcmPlayer, Web
// Audio), talking to a webacp with the voice-call patch through the relay, as the app does
// (src/chat/voice-controller.ts #callOnDevice). Everything the computer says is logged.
import { DUCK, PcmPlayer, base64, openBrowserMic } from '../../src/chat/voice.ts';
import type { MicLike } from '../../src/chat/types.ts';

let ws: WebSocket | null = null;
let mic: MicLike | null = null;
let player: PcmPlayer | null = null;
let nextId = 1;
const pending = new Map<number, (m: any) => void>();
/** [ms (Date.now), what, detail] */
const log: [number, string, any][] = [];
let pcm: Int16Array[] = [];
let size = 0;
/** The first loud piece of the microphone after `mark()` (afplay's lag). */
let loudAfter = 0;
let loudAt = 0;

const b64url = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const send = (m: unknown) => ws?.send(JSON.stringify(m));
function request(method: string, params: unknown = {}): Promise<any> {
	const id = nextId++;
	return new Promise((ok, no) => {
		pending.set(id, (m) => (m.error ? no(new Error(`${method}: ${m.error.message}`)) : ok(m.result)));
		send({ jsonrpc: '2.0', id, method, params });
	});
}

function onMessage(m: any) {
	if (m.id !== undefined && !m.method) return pending.get(m.id)?.(m);
	const p = m.params ?? {};
	switch (m.method) {
		case '_webacp/speech/audio':
			if (typeof p.stream === 'string' && p.stream.startsWith('call-')) {
				player?.play(p.stream, p.seq, p.data, p.rate);
				log.push([Date.now(), 'audio', { stream: p.stream, seq: p.seq, text: p.text }]);
			}
			return;
		case '_webacp/voice/barge':
			if (p.action === 'duck') player?.duck(DUCK);
			else if (p.action === 'release') player?.duck(1);
			else if (p.action === 'interrupt') player?.flush();
			return void log.push([Date.now(), p.action, null]);
		case '_webacp/voice/hearing':
		case '_webacp/voice/heard':
		case '_webacp/voice/turn_ended':
		case '_webacp/voice/error':
		case '_webacp/speech/done':
			return void log.push([Date.now(), m.method.split('/').pop(), p]);
	}
}

function samples(s: Int16Array) {
	let sum = 0;
	for (let i = 0; i < s.length; i++) sum += (s[i]! / 32768) ** 2;
	if (loudAfter && !loudAt && Math.sqrt(sum / s.length) * 4 > 0.08) loudAt = Date.now();
	pcm.push(s);
	size += s.length;
	if (size < 1024) return;
	const bytes = new Uint8Array(size * 2);
	let at = 0;
	for (const p of pcm) {
		bytes.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), at);
		at += p.byteLength;
	}
	pcm = [];
	size = 0;
	const playing = player?.playing();
	send({ jsonrpc: '2.0', method: '_webacp/voice/hear', params: { data: base64(bytes), ...(playing ? { playing } : {}) } });
}

(window as any).C = {
	/** Signed in as the paired key (PKCS#8, base64), on the relay. */
	async connect(relay: string, device: string, key: string, pkcs8: string) {
		const der = Uint8Array.from(atob(pkcs8), (c) => c.charCodeAt(0));
		const priv = await crypto.subtle.importKey('pkcs8', der, { name: 'Ed25519' }, false, ['sign']);
		const ts = Date.now();
		const sig = b64url(await crypto.subtle.sign('Ed25519', priv, new TextEncoder().encode(`webacp/connect/v1\n${device}\n${ts}`)));
		ws = new WebSocket(`${relay}/v1/connect?device=${device}&key=${key}&ts=${ts}&sig=${sig}`);
		await new Promise<void>((online, failed) => {
			ws!.onmessage = (e) => {
				const m = JSON.parse(e.data);
				if (m.method === '_webacp/status' && m.params.device === 'online') online();
				onMessage(m);
			};
			ws!.onclose = (e) => failed(new Error(`closed ${e.code} ${e.reason}`));
		});
	},
	/** The fake agent, a session, the call (pause in seconds). */
	async start(cwd: string, pause: number) {
		await request('initialize', { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent: 'fake' } } });
		const { sessionId } = await request('session/new', { cwd, mcpServers: [] });
		player = new PcmPlayer();
		mic = await openBrowserMic({ pcm: samples, failed: (e) => log.push([Date.now(), 'mic-failed', String(e)]) });
		await request('_webacp/voice/call', { sessionId, pause });
		return sessionId;
	},
	mark() {
		loudAfter = Date.now();
		loudAt = 0;
	},
	loud: () => loudAt,
	playing: () => !!player?.busy,
	take: () => log.splice(0),
	async close() {
		await request('_webacp/voice/hangup').catch(() => {});
		mic?.close();
		player?.close();
		ws?.close();
	},
};
