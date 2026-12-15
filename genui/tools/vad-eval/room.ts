// Talking over the agent on this computer's own speakers and microphone (docs/voice-interruption.md §4.7):
// the page (room-page.ts) runs the app's microphone, gate and barge-in detector live and ducks / stops
// the agent's voice as the app does; `afplay` plays a person talking over it from outside Chrome, so
// the browser's echo canceller takes it for someone in the room. 12 trials: 6 voices, each plainly and
// starting softly, 3–5 s into the agent's voice. The speakers play aloud (~2 minutes).
// Usage: bun tools/vad-eval/room.ts <dir>   (after fetch.sh; macOS: afplay; Chrome; ports 48880/48881)
//   ROTATE=n  start with the n-th of the 12 trials;  VOLUME=0.5  the agent's voice at half (−6 dB)
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { encodeWav } from '../../src/chat/voice.ts';
import { launchChrome } from '../../tests/cdp.ts';

const dir = process.argv[2]!;
const R = 48000, HOP = 1536;
const work = mkdtempSync(join(dir, 'room-'));
const site = join(work, 'site');
mkdirSync(site, { recursive: true });

const load = async (p: string) => new Float32Array(await Bun.file(p).arrayBuffer());
const frameRms = (x: Float32Array) => Float32Array.from({ length: Math.floor(x.length / HOP) }, (_, k) => {
	let s = 0;
	for (let i = k * HOP; i < (k + 1) * HOP; i++) s += x[i]! * x[i]!;
	return Math.sqrt(s / HOP);
});
const pct = (a: Float32Array, q: number) => Float32Array.from(a).sort()[Math.floor(q * a.length)]!;
/** Loud frames at about −16 dBFS (a TTS clip's usual loudness). */
const loud = (x: Float32Array) => {
	const g = 0.15 / pct(frameRms(x), 0.95);
	return x.map((v) => v * g);
};
function onset(x: Float32Array) {
	const r = frameRms(x);
	const thr = pct(r, 0.95) * 0.1;
	for (let k = 0; k < r.length - 10; k++) if (r.slice(k, k + 10).every((v) => v > thr * 0.3) && r[k]! > thr) return k * HOP;
	return 0;
}
/** A reply's voice: its pauses shortened to 0.3 s. */
function squeeze(x: Float32Array) {
	const r = frameRms(x);
	const thr = pct(r, 0.95) * 0.03;
	const keep: number[] = [];
	let quiet = 0;
	for (let k = 0; k < r.length; k++) {
		quiet = r[k]! > thr ? 0 : quiet + 1;
		if (quiet <= 10) keep.push(k);
	}
	const out = new Float32Array(keep.length * HOP);
	keep.forEach((k, i) => out.set(x.subarray(k * HOP, (k + 1) * HOP), i * HOP));
	return out;
}

// The agent: a Chinese and an English reply (~25 s). The people: 3 s from each one's first words.
const a1 = squeeze(await load(`${dir}/work/speech/zh-1.f32`));
const a2 = squeeze(await load(`${dir}/work/speech/en-6.f32`));
const agent = new Float32Array(a1.length + a2.length);
agent.set(a1);
agent.set(a2, a1.length);
await Bun.write(join(site, 'agent.wav'), encodeWav(loud(agent), R));
const people: string[] = [];
for (const name of ['real-en', 'real-de', 'real-es', 'zh-3', 'zh-8', 'en-8']) {
	const raw = await load(`${dir}/work/speech/${name}.f32`);
	const plain = loud(raw.slice(onset(raw), onset(raw) + 3 * R));
	const soft = plain.map((v, i) => (i < 0.6 * R ? v * 10 ** ((-15 * (1 - i / (0.6 * R))) / 20) : v));
	await Bun.write(join(work, `${name}.wav`), encodeWav(plain, R));
	await Bun.write(join(work, `${name}-soft.wav`), encodeWav(soft, R));
	people.push(`${name}.wav`, `${name}-soft.wav`);
}
// ROTATE=n: start with the n-th trial (the first agent voice of a session may meet a fresh echo canceller).
people.push(...people.splice(0, Number(process.env.ROTATE ?? 0) % people.length));
const built = await Bun.build({ entrypoints: [join(import.meta.dir, 'room.html')], outdir: site, target: 'browser', splitting: true });
if (!built.success) throw new AggregateError(built.logs, built.logs.join('\n'));

const server = Bun.serve({
	port: 48880,
	hostname: 'localhost',
	async fetch(req) {
		const file = Bun.file(join(site, new URL(req.url).pathname.slice(1) || 'room.html'));
		return (await file.exists()) ? new Response(file) : new Response('Not found', { status: 404 });
	},
});
const chrome = await launchChrome(48881, work, ['--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']);
type Beat = [number, number, number, number, number, number, string];
const results: { person: string; falseDucks: number; falseInterrupts: number; latency: number | null; log: Beat[] }[] = [];
try {
	const page = await chrome.page();
	await page.goto('http://localhost:48880/room.html');
	await page.waitFor('window.L', 'the page');
	await page.eval('L.open()');
	await page.waitFor('L.ready()', 'Silero', 20_000);
	await Bun.sleep(1000);
	// From afplay's start to the voice reaching the detector, with no agent voice: taken off the latencies.
	const lags: number[] = [];
	for (const p of ['real-en.wav', 'zh-8.wav']) {
		await page.eval('L.take()');
		const t = Date.now();
		await Bun.spawn(['afplay', join(work, p)]).exited;
		const first = (await page.eval<Beat[]>('L.take()')).find((e) => e[0] >= t && e[4] > 0.08);
		if (first) lags.push(first[0] - t);
		await Bun.sleep(800);
	}
	if (!lags.length) throw new Error('the microphone heard nothing of afplay (muted? no microphone permission for Chrome?)');
	const lag = Math.min(...lags);
	console.log(`afplay → the detector: ${lags.join(', ')} ms (${lag} taken off)`);
	for (const [i, person] of people.entries()) {
		await page.eval('L.take()');
		await page.eval(`L.play('/agent.wav', ${Number(process.env.VOLUME ?? 1)})`);
		await Bun.sleep(3000 + (i % 4) * 600);
		const at = Date.now();
		const proc = Bun.spawn(['afplay', join(work, person)]);
		while (Date.now() < at + 4000 && (await page.eval<boolean>('L.playing()'))) await Bun.sleep(50);
		await proc.exited;
		await page.eval('L.stopAgent()');
		const log = await page.eval<Beat[]>('L.take()');
		const before = log.filter((e) => e[0] < at + lag);
		const hit = log.find((e) => e[0] >= at + lag && e[6] === 'interrupt');
		const r = { person, falseDucks: before.filter((e) => e[6] === 'duck').length, falseInterrupts: before.filter((e) => e[6] === 'interrupt').length, latency: hit ? hit[0] - at - lag : null, log };
		results.push(r);
		console.log(`${person.padEnd(17)} ${r.latency === null ? 'NOT interrupted' : `interrupted after ${r.latency} ms`}; before they spoke: ${r.falseDucks} ducks, ${r.falseInterrupts} interruptions`);
		await Bun.sleep(1500);
	}
	await page.eval('L.close()');
} finally {
	await chrome.close();
	server.stop();
	await Bun.write(join(dir, `room-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify(results));
	rmSync(work, { recursive: true, force: true });
}
const lat = results.flatMap((r) => (r.latency === null ? [] : [r.latency])).sort((a, b) => a - b);
console.log(
	`\ninterrupted ${lat.length}/${results.length}; latency p50 ${lat[Math.floor(lat.length / 2)]} ms, p90 ${lat[Math.floor(lat.length * 0.9)]} ms; ` +
		`the agent's voice alone: ${results.reduce((a, r) => a + r.falseDucks, 0)} ducks, ${results.reduce((a, r) => a + r.falseInterrupts, 0)} interruptions`,
);
