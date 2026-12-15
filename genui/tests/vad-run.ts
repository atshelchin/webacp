// Silero VAD in real Chrome: `bun tests/vad-run.ts`. The page (tests/vad-browser.html, built as
// the app is, served under the app's CSP for scripts, fetches and media) opens the browser
// microphone; Chrome's fake capture device plays a WAV: 1 s quiet, 2 s of Chinese speech, key
// clicks, 1 s quiet (tests/fixtures/silero-ref.json's audio, padded). Checks: the worklet and the
// weights load under the CSP, an answer every 32 ms in real time on the audio thread, speech
// heard in the speech and not in the quiet or the clicks. Ports 48870 (page) and 48871 (DevTools).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { encodeWav } from '../src/chat/voice.ts';
import { launchChrome, type Chrome } from './cdp.ts';

const TESTS = import.meta.dir;
const work = mkdtempSync(join(tmpdir(), 'genui-vad-'));
const site = join(work, 'site');
let chrome: Chrome | null = null;
let server: ReturnType<typeof Bun.serve> | null = null;
const CSP = "default-src 'none'; script-src 'self'; connect-src 'self'; media-src 'self' blob:; style-src 'self'";
let failed = 0;
const check = (ok: boolean, what: string) => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
	if (!ok) failed++;
};

try {
	// The fixture: 0.25 s quiet, 2 s speech (0.25–2.25 s), 0.75 s clicks; with 1 s of quiet each side.
	const ref: { audio: string } = await Bun.file(join(TESTS, 'fixtures', 'silero-ref.json')).json();
	const bytes = Buffer.from(ref.audio, 'base64');
	const pcm = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
	const pad = 16_000;
	const samples = new Float32Array(pad + pcm.length + pad);
	for (let i = 0; i < pcm.length; i++) samples[pad + i] = pcm[i]! / 32768;
	const wav = join(work, 'mic.wav');
	await Bun.write(wav, encodeWav(samples, 16_000));
	const speechFrom = 1 + 0.25;
	const speechTo = 1 + 2.25;
	const total = samples.length / 16_000;

	const r = await Bun.build({ entrypoints: [join(TESTS, 'vad-browser.html')], outdir: site, target: 'browser', splitting: true });
	if (!r.success) throw new AggregateError(r.logs, r.logs.join('\n'));
	server = Bun.serve({
		port: 48870,
		hostname: 'localhost',
		async fetch(req) {
			let path = decodeURIComponent(new URL(req.url).pathname);
			if (path.endsWith('/')) path += 'index.html';
			const file = normalize(join(site, path));
			if (!file.startsWith(site + sep) || !(await Bun.file(file).exists())) return new Response('Not found', { status: 404 });
			return new Response(Bun.file(file), { headers: { 'cache-control': 'no-store', 'content-security-policy': CSP } });
		},
	});
	chrome = await launchChrome(48871, work, ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required', '--disable-features=AudioServiceOutOfProcess,AudioServiceSandbox']);
	const page = await chrome.page();
	await page.goto('http://localhost:48870/vad-browser.html');
	await page.waitFor('window.V', 'the page');
	await page.eval('V.start()');
	// The file starts playing when the capture starts: wait it out.
	await page.waitFor(`V.log().length > ${Math.floor((total + 0.5) * 31.25)}`, 'answers for the whole file', (total + 10) * 1000);
	const log = await page.eval<[number, number][]>('V.log()');
	if (process.env.VAD_DEBUG) console.log(log.map((e: number[]) => `${(e[0]! / 1000).toFixed(2)}:${e[1]!.toFixed(2)}/${(e[2] ?? 0).toFixed(3)}`).join(" "));
	await page.eval('V.stop()');

	const ms = await page.eval<number>('V.bench()');
	check(ms < 2, `${ms.toFixed(3)} ms per 32 ms chunk in Chrome (${((ms / 32) * 100).toFixed(1)}% of one core)`);
	const csp = page.problems.filter((p) => p.kind === 'csp');
	check(csp.length === 0, `no CSP violation${csp.length ? `: ${csp.map((p) => p.text).join('; ')}` : ''}`);
	check(log.every(([, p]) => p >= 0 && p <= 1), 'every answer a chance 0–1 (the worklet and weights loaded)');
	// Real time: ~31.25 answers a second, steady (the audio thread keeps up).
	const span = (log.at(-1)![0] - log[0]![0]) / 1000;
	const rate = (log.length - 1) / span;
	check(rate > 29 && rate < 33.5, `${rate.toFixed(2)} answers a second (31.25 expected)`);
	// Where the capture started: the first answer is ~32 ms of audio after it.
	const start = log[0]![0] - 32;
	const at = (from: number, to: number) => log.filter(([t]) => (t - start) / 1000 >= from && (t - start) / 1000 < to).map(([, p]) => p);
	const speech = at(speechFrom + 0.3, speechTo - 0.1);
	const quiet = at(0.1, speechFrom - 0.2);
	const clicks = at(speechTo + 0.3, speechTo + 0.75);
	const share = (list: number[]) => list.filter((p) => p > 0.5).length / Math.max(1, list.length);
	check(share(speech) > 0.7, `speech heard in the speech: ${(share(speech) * 100).toFixed(0)}% of ${speech.length} answers`);
	check(share(quiet) === 0, `nothing heard in the quiet: ${(share(quiet) * 100).toFixed(0)}% of ${quiet.length}`);
	check(share(clicks) < 0.2, `key clicks not taken for speech: ${(share(clicks) * 100).toFixed(0)}% of ${clicks.length}`);
	await chrome.close();
	// MediaRecorder does not start with the audio service in the browser process (needed above to read the
	// file): the recording path runs in a Chrome of its own, on the fake device's beep.
	chrome = await launchChrome(48871, work, ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required']);
	const second = await chrome.page();
	await second.goto('http://localhost:48870/vad-browser.html');
	await second.waitFor('window.V', 'the page');
	await second.eval('V.start()');
	const rec = await second.eval<{ seconds: number; mime: string; riff: string }>('V.record(4000)');
	await second.eval('V.stop()');
	check(rec.mime === 'audio/wav' && rec.riff === 'RIFF' && Math.abs(rec.seconds - 2.5) < 0.05, `a real recording, cut: 0–3.5 s without 0.5–1.5 s is ${rec.seconds.toFixed(3)} s of ${rec.mime}`);
} catch (e) {
	console.log(`FAIL  ${e instanceof Error ? e.message : String(e)}`);
	failed++;
} finally {
	await chrome?.close().catch(() => {});
	server?.stop(true);
	rmSync(work, { recursive: true, force: true });
}
console.log(failed ? `FAIL ${failed}` : 'PASS');
process.exit(failed ? 1 : 0);
