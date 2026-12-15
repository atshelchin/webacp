// Speech on the computer (webacp DESIGN.md §18): the computer has speech installed, so the demo downloads nothing.
// A voice message from Chrome's fake microphone (fixtures/zh.wav) is heard on the computer; "Read aloud" has the
// computer speak the reply, played as it streams in; in a voice conversation the reply is heard while the agent is
// still writing it. Real relay, real `webacp` and speech program, the fake agent.
//
//   node tests/e2e/voice-device.mjs <webacp> <root> <fake-agent.mjs> <speech-models-dir>
//   (DEMO_URL, RELAY as in demo.mjs; WEBACP_SPEECH_BIN: the speech program, default target/release/webacp-speech)
//   <speech-models-dir>: a `speech/models` folder with a language installed (`webacp speech add ja`).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const [bin, root, fake, models] = process.argv.slice(2);
const DEMO = process.env.DEMO_URL ?? 'http://localhost:5280/demo';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8797';
const here = path.dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (ok, what, extra = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && extra !== '' ? `  (${extra})` : ''}`);
	if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const str = JSON.stringify;

// The agent's answer, written four characters every 150 ms (about 4 s in all).
const REPLY = '好的，我记下了。下午三点去医院看牙医，回来以后把读书清单整理一下，再给妈妈打个电话。还有别的要我帮忙安排的吗？';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-voice-device-'));
fs.mkdirSync(path.join(home, 'data', 'speech'), { recursive: true });
fs.symlinkSync(path.resolve(models), path.join(home, 'data', 'speech', 'models'));
const logFile = path.join(home, 'agent.jsonl');
fs.writeFileSync(
	path.join(home, 'config.toml'),
	`apps_dir = ${str(path.join(home, 'apps'))}
[memory]
enabled = false
[speech]
auto = false
# The person speaks Mandarin (fixtures/zh.wav): their computer is set to it.
lang = "zh"
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(logFile)}, FAKE_AGENT_REPLY = ${str(REPLY)}, FAKE_AGENT_CHUNK_MS = "150" }
`
);
const speechBin = process.env.WEBACP_SPEECH_BIN ?? path.resolve(here, '../../../target/release/webacp-speech');
const env = { ...process.env, WEBACP_HOME: home, WEBACP_SPEECH_BIN: speechBin, RUST_LOG: 'webacp=info' };
const prompts = () =>
	fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => 'text' in e) : [];

// A fresh profile: nothing of the browser's own speech model.
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-voice-device-profile-'));
const context = await chromium.launchPersistentContext(profile, {
	channel: 'chrome',
	headless: true,
	args: [
		'--use-fake-ui-for-media-stream',
		'--use-fake-device-for-media-stream',
		`--use-file-for-fake-audio-capture=${path.join(here, 'fixtures', 'zh.wav')}`,
		'--autoplay-policy=no-user-gesture-required',
		'--disable-features=LocalNetworkAccessChecks'
	]
});
let up;
try {
	const page = await context.newPage();
	const asr = [];
	page.on('request', (r) => /asr|sense-?voice|\.onnx/i.test(r.url()) && asr.push(r.url()));
	await page.goto(DEMO);
	await page.evaluate(({ relay }) => (localStorage.setItem('webacp.relay', relay), localStorage.setItem('webacp.agent', 'fake')), { relay: RELAY });
	// Count the audio the page is given to play.
	await page.addInitScript(() => {
		window.__played = 0;
		window.__starts = [];
		// What is played, sample by sample (a checksum): a reply read again must sound as it did.
		window.__pcm = { n: 0, sum: 0 };
		const start = AudioBufferSourceNode.prototype.start;
		AudioBufferSourceNode.prototype.start = function (...args) {
			window.__played += this.buffer?.duration ?? 0;
			window.__starts.push(Date.now());
			// Played, not rendered (a recording made into a WAV file).
			const data = this.context instanceof OfflineAudioContext ? [] : (this.buffer?.getChannelData(0) ?? []);
			for (let i = 0; i < data.length; i++) window.__pcm.sum += Math.round(Math.abs(data[i]) * 32768) * ((window.__pcm.n + i) % 7 + 1);
			window.__pcm.n += data.length;
			return start.apply(this, args);
		};
	});
	await page.reload();

	await page.getByRole('button', { name: 'Connect your computer' }).click();
	const code = (await page.locator('.waiting strong').textContent({ timeout: 15000 }))?.trim() ?? '';
	const paired = spawnSync(bin, ['pair', code, '--relay', RELAY, '--yes'], { env, encoding: 'utf8', input: '' });
	check(paired.status === 0, 'the computer pairs', paired.stderr.slice(-300));
	up = spawn(bin, ['up', '--root', root], { env, stdio: ['ignore', 'ignore', 'pipe'] });

	const record = page.getByRole('button', { name: 'Record a voice message' });
	for (let i = 0; i < 60 && !(await record.isEnabled().catch(() => false)); i++) await sleep(500);
	await sleep(1500);
	await record.click();
	await sleep(4000);
	await page.locator('.recording').screenshot({ path: path.join(os.tmpdir(), 'webacp-recording-bar.png') }).catch(() => {});
	await sleep(5500);
	await page.getByRole('button', { name: 'Send the voice message' }).click();
	await page.getByText('done', { exact: true }).first().waitFor({ timeout: 60000 }).catch(() => {});
	const told = prompts().find((p) => p.text.includes('voice message'))?.text ?? prompts().at(-1)?.text ?? '';
	check(told.includes('as speech recognition on this computer heard it') && told.includes('医院看牙医'), 'the agent gets the words heard on the computer', told.slice(-160));
	check(await page.getByText('看牙医').first().isVisible().catch(() => false), 'the words show under the voice message');
	check(asr.length === 0, 'the browser downloaded no speech model', asr.slice(0, 2).join(' '));

	// The reply to a voice message is read aloud by itself, as it is written.
	const voiceLog = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
	await page.getByRole('button', { name: 'Stop reading' }).waitFor({ state: 'detached', timeout: 60000 }).catch(() => {});
	const firstReply = voiceLog().find((e) => e.replyStarted)?.replyStarted;
	const firstEnd = voiceLog().find((e) => e.replyEnded)?.replyEnded;
	const auto = (await page.evaluate(() => window.__starts)).find((t) => t >= firstReply);
	check(auto !== undefined && auto < firstEnd, `the reply to a voice message is read aloud by itself, while being written (${auto - firstReply} ms in)`);

	const autoPcm = await page.evaluate(() => window.__pcm);

	// Settings: the voices of the computer.
	await page.getByRole('button', { name: 'Settings' }).click();
	await page.getByText('Voice', { exact: true }).first().waitFor({ timeout: 10000 }).catch(() => {});
	await sleep(1500);
	await page.screenshot({ path: path.join(os.tmpdir(), 'webacp-settings.png') });
	check(await page.getByRole('combobox', { name: /Voice for/ }).first().isVisible().catch(() => false), 'the settings offer a voice for each language the computer speaks');
	await page.getByRole('button', { name: 'Close the settings' }).click();
	await page.evaluate(() => ((window.__played = 0), (window.__pcm = { n: 0, sum: 0 })));

	// Read the reply aloud: the computer speaks, the page plays it as it comes.
	await page.getByRole('button', { name: 'Read aloud' }).last().click();
	const stopping = await page.getByRole('button', { name: 'Stop reading' }).first().waitFor({ timeout: 10000 }).then(() => true).catch(() => false);
	check(stopping, 'reading starts');
	await page.getByRole('button', { name: 'Stop reading' }).waitFor({ state: 'detached', timeout: 60000 }).catch(() => {});
	const played = await page.evaluate(() => window.__played);
	check(played > 1, `the computer's speech is played (${played.toFixed(1)} s)`);
	const againPcm = await page.evaluate(() => window.__pcm);
	check(
		// The same samples, but for rounding (a sample a step apart now and then).
		againPcm.n === autoPcm.n && Math.abs(againPcm.sum - autoPcm.sum) < autoPcm.sum * 1e-5,
		'the reply read again sounds as it did when read by itself (the same voice, the same take)',
		`${autoPcm.n} samples (${autoPcm.sum}), then ${againPcm.n} (${againPcm.sum})`
	);

	// A voice conversation: say something, and the reply is spoken while the agent is still writing it.
	const before = prompts().length;
	await page.evaluate(() => (window.__starts = []));
	await page.getByRole('button', { name: 'Voice conversation' }).click();
	// The fake microphone plays its file over and over, with no pause to end the turn: send by hand, then mute it,
	// or it would talk over the reply (which stops the voice, as a person talking over it should).
	await sleep(10000);
	await page.getByRole('button', { name: 'Send now' }).click();
	await page.getByRole('button', { name: 'Mute' }).click();
	// A loud room must not interrupt playback while muted. Override only
	// the meter, after recording the actual voice fixture.
	await page.evaluate(() => {
		AnalyserNode.prototype.getByteTimeDomainData = (samples) => samples.fill(200);
		window.__interruptions = 0;
		const stop = AudioBufferSourceNode.prototype.stop;
		AudioBufferSourceNode.prototype.stop = function (...args) {
			if (!(this.context instanceof OfflineAudioContext)) window.__interruptions++;
			return stop.apply(this, args);
		};
	});
	for (let i = 0; i < 120 && prompts().length === before; i++) await sleep(500);
	check(prompts().length > before, 'in a voice conversation, what was said reaches the agent');
	const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
	for (let i = 0; i < 60 && !log().some((e) => e.replyEnded && e.replyEnded > Date.now() - 120000 && log().filter((x) => x.replyEnded).length >= 2); i++) await sleep(500);
	await sleep(3000);
	const ends = log().filter((e) => e.replyEnded).map((e) => e.replyEnded);
	const begins = log().filter((e) => e.replyStarted).map((e) => e.replyStarted);
	const [replyStarted, replyEnded] = [begins.at(-1), ends.at(-1)];
	const starts = await page.evaluate(() => window.__starts);
	const firstSound = starts.find((t) => t >= replyStarted);
	check(firstSound !== undefined && firstSound < replyEnded, `the reply is heard while it is being written (first sound ${firstSound - replyStarted} ms after the agent began, ${replyEnded - firstSound} ms before it finished)`, str({ replyStarted, replyEnded, starts }));
	check(firstSound !== undefined && await page.evaluate(() => window.__interruptions === 0), 'noise while muted never interrupts the spoken reply');
	await page.getByRole('button', { name: 'End the voice conversation' }).click().catch(() => {});
} catch (error) {
	check(false, 'the run went through', String(error).split('\n')[0]);
} finally {
	up?.kill('SIGINT');
	await context.close();
	await sleep(500);
	fs.rmSync(profile, { recursive: true, force: true });
	if (failures) console.log(`kept for a look: ${home}`);
	else fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
console.log(failures ? `${failures} FAILED` : 'all passed');
process.exit(failures ? 1 : 0);
