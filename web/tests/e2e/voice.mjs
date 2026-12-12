// No speech on the computer yet (webacp 0.10 or later without a language installed): the demo downloads nothing into
// the browser. A voice message from Chrome's fake microphone (fixtures/zh.wav) goes to the agent as a recording the
// computer keeps, the page asks the computer to get speech, and the voice settings say so. Real relay, real `webacp`
// (copied alone, so it has no speech program beside it, and pointed at a release that does not exist, so getting
// speech fails at once instead of downloading), the fake agent.
//
//   node tests/e2e/voice.mjs <webacp> <root> <fake-agent.mjs>      (DEMO_URL, RELAY as in demo.mjs)
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const [built, root, fake] = process.argv.slice(2);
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

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-voice-'));
const bin = path.join(home, path.basename(built));
fs.copyFileSync(built, bin);
fs.chmodSync(bin, 0o755);
const logFile = path.join(home, 'agent.jsonl');
fs.writeFileSync(
	path.join(home, 'config.toml'),
	`apps_dir = ${str(path.join(home, 'apps'))}
[memory]
enabled = false
[speech]
auto = false
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(logFile)} }
`
);
const env = { ...process.env, WEBACP_HOME: home, WEBACP_REPO: 'webacp-test/no-such-repo', RUST_LOG: 'webacp=info' };
delete env.WEBACP_SPEECH_BIN;
const prompts = () =>
	fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => 'text' in e) : [];

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-voice-profile-'));
const context = await chromium.launchPersistentContext(profile, {
	channel: 'chrome',
	headless: true,
	args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${path.join(here, 'fixtures', 'zh.wav')}`, '--disable-features=LocalNetworkAccessChecks']
});
let up;
try {
	const page = await context.newPage();
	const fetched = [];
	page.on('request', (r) => /\.onnx|\.wasm|\.data$|asr|sense-?voice|models\.webacp\.dev/i.test(r.url()) && fetched.push(r.url()));
	await page.goto(DEMO);
	await page.evaluate(({ relay }) => (localStorage.setItem('webacp.relay', relay), localStorage.setItem('webacp.agent', 'fake')), { relay: RELAY });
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
	await sleep(9500);
	await page.getByRole('button', { name: 'Send the voice message' }).click();
	const asked = await page.getByText(/Getting speech for/).first().waitFor({ timeout: 15000 }).then(() => true).catch(() => false);
	check(asked, 'the page asks the computer to get speech');
	await page.getByText('done', { exact: true }).first().waitFor({ timeout: 60000 }).catch(() => {});
	const told = prompts().at(-1)?.text ?? '';
	check(/voice message/i.test(told) && /\.wav/.test(told), 'the agent gets the recording, kept on the computer', told.slice(-200));
	const failed = await page.getByText(/Could not get speech/).first().waitFor({ timeout: 30000 }).then(() => true).catch(() => false);
	check(failed, 'getting speech that cannot be had says so');
	await page.getByRole('button', { name: 'Settings' }).click();
	const install = page.getByRole('button', { name: 'Install' }).first();
	check(await install.waitFor({ timeout: 10000 }).then(() => true).catch(() => false), 'the voice settings offer each language to install on the computer');
	check(fetched.length === 0, 'the browser downloaded no speech model', fetched.slice(0, 2).join(' '));
} catch (error) {
	check(false, 'the run went through', String(error).split('\n')[0]);
} finally {
	up?.kill('SIGINT');
	await context.close();
	await sleep(500);
	fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
	if (failures) console.log(`kept for a look: ${home}`);
	else fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
}
console.log(failures ? `${failures} FAILED` : 'all passed');
process.exit(failures ? 1 : 0);
