// A voice call on this computer's own speakers and microphone (webacp docs/notes/voice-call.md): the page
// (call-page.ts) is only the microphone and the speaker, as the app is in a call; a webacp with the
// voice-call patch listens, prompts a stand-in agent and reads its (long) reply aloud through the
// speakers. `afplay` (outside Chrome: not in its echo canceller's reference) plays a person: a first
// question, then, a few seconds into each reply, someone talking over it. Measured: their words
// heard, how soon the reply's voice stops when talked over, and whether the reply's own voice ever
// ducks, stops or makes a turn by itself. The speakers play aloud (~2–3 minutes).
//
// Usage: bun tools/vad-eval/call-room.ts <corpus dir> <webacp> <webacp source> <speech models>
//   <webacp>: built with docs/webacp/voice-call-on-0.10.3.patch; <webacp source>: its tree (the
//   stand-in agent, tests/e2e/fake-agent.mjs). A local relay on ws://127.0.0.1:8787
//   (crates/webacp-relay: npm run dev). WEBACP_SPEECH_BIN: the speech program. TRIALS=8.
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { encodeWav } from '../../src/chat/voice.ts';
import { type Page, launchChrome } from '../../tests/cdp.ts';

const [dir, webacp, source, models] = process.argv.slice(2) as [string, string, string, string];
const R = 48000, HOP = 1536;
const RELAY = 'ws://127.0.0.1:8787', HTTP = 'http://127.0.0.1:8787', ORIGIN = 'http://localhost:48880';
const TRIALS = Number(process.env.TRIALS ?? 8);
const work = mkdtempSync(join(resolve(dir), 'call-'));
const site = join(work, 'site');
mkdirSync(site, { recursive: true });

// The people: 3 s from each one's first words; talking over the reply, plainly or starting softly.
const load = async (p: string) => new Float32Array(await Bun.file(p).arrayBuffer());
const frameRms = (x: Float32Array) => Float32Array.from({ length: Math.floor(x.length / HOP) }, (_, k) => {
	let s = 0;
	for (let i = k * HOP; i < (k + 1) * HOP; i++) s += x[i]! * x[i]!;
	return Math.sqrt(s / HOP);
});
const pct = (a: Float32Array, q: number) => Float32Array.from(a).sort()[Math.floor(q * a.length)]!;
const onset = (x: Float32Array) => {
	const r = frameRms(x);
	const thr = pct(r, 0.95) * 0.1;
	for (let k = 0; k < r.length - 10; k++) if (r.slice(k, k + 10).every((v) => v > thr * 0.3) && r[k]! > thr) return k * HOP;
	return 0;
};
const people: string[] = [];
for (const name of ['real-en', 'real-de', 'real-es', 'en-8', 'zh-8', 'zh-3']) {
	const raw = await load(`${dir}/work/speech/${name}.f32`);
	const clip = raw.slice(onset(raw), onset(raw) + 3 * R);
	const g = 0.15 / pct(frameRms(clip), 0.95);
	const plain = clip.map((v) => v * g);
	const soft = plain.map((v, i) => (i < 0.6 * R ? v * 10 ** ((-15 * (1 - i / (0.6 * R))) / 20) : v));
	await Bun.write(join(work, `${name}.wav`), encodeWav(plain, R));
	await Bun.write(join(work, `${name}-soft.wav`), encodeWav(soft, R));
	people.push(`${name}.wav`, `${name}-soft.wav`);
}

// The computer: its own home, the stand-in agent writing a long reply (its gist read aloud is ~20 s).
const REPLY =
	'The weather today is mild and dry. In the morning it will be cloudy. By noon the sun comes out. ' +
	'The afternoon stays warm, around twenty degrees. In the evening a light wind picks up from the west. ' +
	'Tomorrow looks much the same, perhaps a little cooler. Rain is not expected before the weekend. ' +
	'On Saturday showers move in from the coast and last into Sunday morning.';
const home = join(work, 'home');
mkdirSync(join(home, 'data', 'speech'), { recursive: true });
symlinkSync(resolve(models), join(home, 'data', 'speech', 'models'));
const root = join(work, 'root');
mkdirSync(root);
writeFileSync(
	join(home, 'config.toml'),
	`apps_dir = ${JSON.stringify(join(home, 'apps'))}
auto_update = false
[speech]
auto = false
lang = "en"
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${JSON.stringify(resolve(source, 'tests/e2e/fake-agent.mjs'))}]
env = { FAKE_AGENT_LOG = ${JSON.stringify(join(work, 'agent.jsonl'))}, FAKE_AGENT_REPLY = ${JSON.stringify(REPLY)}, FAKE_AGENT_CHUNK_MS = "30" }
`,
);
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: 'webacp=info' };

// A key of the page's own, paired with the computer for this origin.
const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
const b64url = (b: ArrayBuffer) => Buffer.from(b).toString('base64url');
const key = b64url(await crypto.subtle.exportKey('raw', pair.publicKey));
const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', pair.privateKey)).toString('base64');
const created = await (await fetch(`${HTTP}/v1/pair`, { method: 'POST', headers: { 'content-type': 'application/json', Origin: ORIGIN }, body: JSON.stringify({ key, name: 'call-room' }) })).json();
Bun.spawnSync([webacp, 'pair', created.code, '--relay', RELAY, '--yes'], { env, stdin: 'ignore' });
const { device } = await (await fetch(`${HTTP}/v1/pair/status?code=${created.code}&key=${key}`)).json();
if (!device) throw new Error(`pairing failed: ${JSON.stringify(created)}`);

const up = Bun.spawn([webacp, 'up', '--root', root], { env, stderr: 'pipe', stdout: 'ignore' });
let upLog = '';
void (async () => {
	for await (const chunk of up.stderr) upLog += new TextDecoder().decode(chunk);
})();
for (let i = 0; i < 100 && !upLog.includes('connected to the relay'); i++) await Bun.sleep(100);

const built = await Bun.build({ entrypoints: [join(import.meta.dir, 'call-room.html')], outdir: site, target: 'browser', splitting: true });
if (!built.success) throw new AggregateError(built.logs, built.logs.join('\n'));
const server = Bun.serve({
	port: 48880,
	hostname: 'localhost',
	async fetch(req) {
		const file = Bun.file(join(site, new URL(req.url).pathname.slice(1) || 'call-room.html'));
		return (await file.exists()) ? new Response(file) : new Response('Not found', { status: 404 });
	},
});
const chrome = await launchChrome(48881, work, ['--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']);
type Event = [number, string, any];
const events: Event[] = [];
const say = async (page: Page, file: string) => {
	await page.eval('C.mark()');
	const at = Date.now();
	await Bun.spawn(['afplay', join(work, file)]).exited;
	const loud = await page.eval<number>('C.loud()');
	return { at, lag: loud ? loud - at : NaN };
};
const waitFor = async (page: Page, test: (e: Event) => boolean, ms: number, from = 0) => {
	for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) {
		events.push(...(await page.eval<Event[]>('C.take()')));
		const found = events.find((e) => e[0] >= from && test(e));
		if (found) return found;
	}
	return null;
};
const results: Record<string, unknown>[] = [];
try {
	const page = await chrome.page();
	await page.goto(`${ORIGIN}/call-room.html`);
	await page.waitFor('window.C', 'the page');
	await page.eval(`C.connect(${JSON.stringify(RELAY)}, ${JSON.stringify(device)}, ${JSON.stringify(key)}, ${JSON.stringify(pkcs8)})`);
	await page.eval(`C.start(${JSON.stringify(root)}, 1)`);
	await Bun.sleep(1500);
	// The first question: heard, answered aloud.
	const first = await say(page, 'real-en.wav');
	const heard = await waitFor(page, (e) => e[1] === 'heard' && !e[2].queued, 15_000, first.at);
	console.log(`first question heard ${heard ? `${heard[0] - first.at} ms after it began: "${heard[2].text}"` : 'NEVER'}; afplay → the microphone ${first.lag} ms`);
	for (let t = 0; t < TRIALS; t++) {
		const person = people[t % people.length]!;
		const audio = await waitFor(page, (e) => e[1] === 'audio', 15_000, Date.now() - 20_000);
		if (!audio) {
			console.log('the reply never sounded');
			break;
		}
		events.length = 0;
		// Its voice alone for a while: nothing may duck it, stop it or be heard as a turn.
		await Bun.sleep(2500 + (t % 4) * 500);
		const alone = await page.eval<Event[]>('C.take()');
		const spoken = await page.eval<boolean>('C.playing()');
		const over = await say(page, person);
		const stopped = await waitFor(page, (e) => e[1] === 'interrupt', 3000, over.at);
		const words = await waitFor(page, (e) => e[1] === 'heard' && !e[2].queued, 12_000, over.at);
		const r = {
			person,
			spoken,
			falseDucks: alone.filter((e) => e[1] === 'duck').length,
			falseStops: alone.filter((e) => e[1] === 'interrupt').length,
			falseTurns: alone.filter((e) => e[1] === 'heard').length,
			stoppedAfter: stopped ? stopped[0] - over.at - (Number.isFinite(over.lag) ? over.lag : 0) : null,
			heard: words?.[2].text ?? null,
		};
		results.push(r);
		console.log(
			`${person.padEnd(16)} ${r.stoppedAfter === null ? 'NOT stopped' : `stopped ${r.stoppedAfter} ms after their voice reached the mic`}; heard "${r.heard}"; ` +
				`before they spoke: ${r.falseDucks} ducks, ${r.falseStops} stops, ${r.falseTurns} turns${spoken ? '' : ' (the reply was not sounding!)'}`,
		);
		events.length = 0;
	}
	await page.eval('C.close()');
} finally {
	await chrome.close();
	server.stop();
	up.kill();
	await up.exited;
	await Bun.write(join(dir, `call-room-${new Date().toISOString().replace(/[:.]/g, '-')}.json`), JSON.stringify({ results, log: upLog.slice(-20_000) }));
	try {
		rmSync(work, { recursive: true, force: true, maxRetries: 5 });
	} catch {
		console.log(`(left ${work})`);
	}
}
const lat = results.flatMap((r) => (typeof r.stoppedAfter === 'number' ? [r.stoppedAfter] : [])).sort((a, b) => a - b);
console.log(
	`\nstopped ${lat.length}/${results.length}; p50 ${lat[Math.floor(lat.length / 2)]} ms, p90 ${lat[Math.floor(lat.length * 0.9)]} ms; ` +
		`its voice alone: ${results.reduce((a, r) => a + (r.falseDucks as number), 0)} ducks, ${results.reduce((a, r) => a + (r.falseStops as number), 0)} stops, ${results.reduce((a, r) => a + (r.falseTurns as number), 0)} turns`,
);
