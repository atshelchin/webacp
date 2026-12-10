// A voice message heard in the browser: Chrome's fake microphone plays fixtures/zh.wav, the page recognizes it
// (listen.svelte.ts) and sends the words, not the audio, so the computer has no speech to do. Real relay, real
// `webacp`, the fake agent. The browser profile is kept between runs for the model (240 MB); the page's own data is
// cleared each time.
//
//   node tests/e2e/voice.mjs <webacp> <root> <fake-agent.mjs>      (DEMO_URL, RELAY as in demo.mjs)
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const [bin, root, fake] = process.argv.slice(2);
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
const logFile = path.join(home, 'agent.jsonl');
fs.writeFileSync(
	path.join(home, 'config.toml'),
	`apps_dir = ${str(path.join(home, 'apps'))}
[memory]
enabled = false
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(logFile)} }
`
);
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: 'webacp=info' };
const prompts = () =>
	fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => 'text' in e) : [];

const context = await chromium.launchPersistentContext(path.join(os.tmpdir(), 'webacp-demo-asr-profile'), {
	channel: 'chrome',
	headless: true,
	args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${path.join(here, 'fixtures', 'zh.wav')}`]
});
let up;
try {
	const page = await context.newPage();
	// A clean page, the model kept: this origin's storage, not its Cache Storage.
	await page.goto(DEMO);
	await page.evaluate(async () => {
		localStorage.clear();
		sessionStorage.clear();
		for (const db of (await indexedDB.databases?.()) ?? []) if (db.name) indexedDB.deleteDatabase(db.name);
	});
	await page.evaluate(({ relay }) => (localStorage.setItem('webacp.relay', relay), localStorage.setItem('webacp.agent', 'fake')), { relay: RELAY });
	await page.reload();

	await page.getByRole('button', { name: 'Connect your computer' }).click();
	const code = (await page.locator('.waiting strong').textContent({ timeout: 15000 }))?.trim() ?? '';
	const paired = spawnSync(bin, ['pair', code, '--relay', RELAY, '--yes'], { env, encoding: 'utf8', input: '' });
	check(paired.status === 0, 'the computer pairs', paired.stderr.slice(-300));
	up = spawn(bin, ['up', '--root', root], { env, stdio: ['ignore', 'ignore', 'pipe'] });

	// "Voice messages heard by: this browser" (the default) gets the model ready.
	await page.getByRole('button', { name: 'Settings' }).click();
	const heardBy = page.getByLabel('Voice messages heard by');
	await heardBy.selectOption('computer');
	await heardBy.selectOption('browser');
	await page.getByText('Getting the speech model').waitFor({ state: 'detached', timeout: 600000 }).catch(() => {});
	check(!(await page.getByText('Could not get it').isVisible()), 'the speech model is ready in the browser');

	const record = page.getByRole('button', { name: 'Record a voice message' });
	for (let i = 0; i < 60 && !(await record.isEnabled().catch(() => false)); i++) await sleep(500);
	await record.click();
	await sleep(9500);
	await page.getByRole('button', { name: 'Send the voice message' }).click();
	await page.getByText('done', { exact: true }).first().waitFor({ timeout: 60000 }).catch(() => {});
	const told = prompts().find((p) => p.text.includes('voice message'))?.text ?? prompts().at(-1)?.text ?? '';
	check(told.includes('as speech recognition in the browser heard it') && told.includes('医院看牙医'), 'the agent gets the words heard in the browser', told.slice(-160));
	check(!/audio|\.wav/i.test(told.replace('voice message', '')), 'and no audio for the computer to transcribe', told.slice(-160));
	check(await page.getByText('看牙医').first().isVisible().catch(() => false), 'the words show under the voice message');
	check(!fs.existsSync(path.join(home, 'data/voice-venv')) && !fs.existsSync(path.join(home, 'data/models')), 'the computer installed nothing for speech');
} catch (error) {
	check(false, 'the run went through', String(error).split('\n')[0]);
} finally {
	up?.kill('SIGINT');
	await context.close();
	await sleep(500);
	if (failures) console.log(`kept for a look: ${home}`);
	else fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : 'all passed');
process.exit(failures ? 1 : 0);
