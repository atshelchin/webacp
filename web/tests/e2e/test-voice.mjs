// Both speech scenarios pair a fresh browser with a real CLI and record
// the same clip. Only the installed-device case needs a streaming reply.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

import { agentLog, check, failures, finish, sleep } from './test-device.mjs';

const DEMO = process.env.DEMO_URL ?? 'http://localhost:5280/demo';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8797';
const here = path.dirname(fileURLToPath(import.meta.url));
const str = JSON.stringify;

export async function recordVoice({ built, root, fake, models, reply, measureAudio }, scenario) {
	const name = reply ? 'voice-device' : 'voice';
	const home = fs.mkdtempSync(path.join(os.tmpdir(), `webacp-${name}-`));
	const logFile = path.join(home, 'agent.jsonl');
	const log = () => agentLog(logFile);
	const prompts = () => log().filter((e) => 'text' in e);
	const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: 'webacp=info' };
	let bin = built;
	if (reply) {
		fs.mkdirSync(path.join(home, 'data', 'speech'), { recursive: true });
		fs.symlinkSync(path.resolve(models), path.join(home, 'data', 'speech', 'models'));
		env.WEBACP_SPEECH_BIN = process.env.WEBACP_SPEECH_BIN ?? path.resolve(here, '../../../target/release/webacp-speech');
	} else {
		bin = path.join(home, path.basename(built));
		fs.copyFileSync(built, bin);
		fs.chmodSync(bin, 0o755);
		env.WEBACP_REPO = 'webacp-test/no-such-repo';
		delete env.WEBACP_SPEECH_BIN;
	}
	// With speech installed, match the computer's language to fixtures/zh.wav.
	const agentEnv = reply ? `, FAKE_AGENT_REPLY = ${str(reply)}, FAKE_AGENT_CHUNK_MS = "150"` : '';
	fs.writeFileSync(path.join(home, 'config.toml'), `auto_update = false
apps_dir = ${str(path.join(home, 'apps'))}
[memory]
enabled = false
[speech]
auto = false
${reply ? 'lang = "zh"' : ''}
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(logFile)}${agentEnv} }
`);

	// A fresh profile: nothing of the browser's own speech model.
	const profile = fs.mkdtempSync(path.join(os.tmpdir(), `webacp-${name}-profile-`));
	const context = await chromium.launchPersistentContext(profile, {
		channel: 'chrome',
		headless: true,
		args: [
			'--use-fake-ui-for-media-stream',
			'--use-fake-device-for-media-stream',
			`--use-file-for-fake-audio-capture=${path.join(here, 'fixtures', 'zh.wav')}`,
			...(reply ? ['--autoplay-policy=no-user-gesture-required'] : []),
			'--disable-features=LocalNetworkAccessChecks'
		]
	});
	let up;
	try {
		const page = await context.newPage();
		const fetched = [];
		const speechAsset = reply ? /asr|sense-?voice|\.onnx/i : /\.onnx|\.wasm|\.data$|asr|sense-?voice|models\.webacp\.dev/i;
		page.on('request', (r) => speechAsset.test(r.url()) && fetched.push(r.url()));
		await page.goto(DEMO);
		await page.evaluate(({ relay }) => (localStorage.setItem('webacp.relay', relay), localStorage.setItem('webacp.agent', 'fake')), { relay: RELAY });
		if (measureAudio) await page.addInitScript(measureAudio);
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
		if (reply) {
			await sleep(4000);
			await page.locator('.recording').screenshot({ path: path.join(os.tmpdir(), 'webacp-recording-bar.png') }).catch(() => {});
			await sleep(5500);
		} else await sleep(9500);
		await page.getByRole('button', { name: 'Send the voice message' }).click();
		await scenario({ page, log, prompts, fetched });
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
	finish();
}
