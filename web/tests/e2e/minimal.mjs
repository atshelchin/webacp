// Run with a local relay and system Chrome. No wallet, agent subscription or user home is used.
// RELAY=ws://127.0.0.1:8787 node web/tests/e2e/minimal.mjs target/debug/webacp
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright-core';

const relay = process.env.RELAY ?? 'ws://127.0.0.1:8787';
const bin = path.resolve(process.argv[2]);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-minimal-'));
const root = path.join(home, 'project');
const env = { ...process.env, WEBACP_HOME: home };
const fake = fileURLToPath(new URL('../../../tests/e2e/fake-agent.mjs', import.meta.url));
const run = (...args) => {
	const pending = promisify(execFile)(bin, args, { env, timeout: 45_000 });
	pending.child.stdin.end();
	return pending;
};
const html = fs.readFileSync(new URL('../../../examples/minimal/index.html', import.meta.url));
const server = createServer((req, res) => {
	if (req.url === '/') res.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
	else res.writeHead(503).end();
});
let browser, up;
try {
	fs.mkdirSync(root);
	fs.writeFileSync(path.join(home, 'config.toml'), [
		'auto_update = false',
		'apps_dir = ' + JSON.stringify(path.join(home, 'apps')),
		'[[agents]]', 'id = "fake"', 'name = "Fake"', 'command = "node"',
		'args = ' + JSON.stringify([fake]),
		'env = { FAKE_AGENT_LOG = ' + JSON.stringify(path.join(home, 'agent.jsonl')) + ' }'
	].join('\n'));
	server.listen(0, '127.0.0.1');
	await once(server, 'listening');
	const origin = 'http://127.0.0.1:' + server.address().port;
	browser = await chromium.launch({ channel: 'chrome', headless: true });
	const context = await browser.newContext();
	const errors = [];
	async function open() {
		const page = await context.newPage();
		page.on('pageerror', (error) => errors.push(error.message));
		await page.goto(origin);
		await page.fill('#relay', relay);
		await page.locator('#relay').blur();
		return page;
	}
	const page = await open();
	await page.click('#pair');
	const commands = await page.textContent('#pairing pre');
	const code = commands.match(/webacp pair ([A-Z0-9-]+)/)?.[1];
	assert.ok(code);
	await run('pair', code, '--relay', relay, '--yes');
	up = spawn(bin, ['up', '--root', root], { env, stdio: 'ignore' });
	await page.click('#connect');
	await page.selectOption('#agent', 'fake', { timeout: 45_000 });
	await page.click('#start');
	await page.fill('#prompt', 'x'.repeat(160000));
	await page.click('#send');
	await page.locator('#chat').filter({ hasText: '[end_turn]' }).waitFor();
	console.log('PASS  encrypted 160,000-character prompt');
	const second = await open();
	await second.click('#connect');
	await second.waitForSelector('#start:enabled');
	await page.click('#forget');
	await page.getByText('Forgotten here.', { exact: false }).waitFor();
	for (const id of ['connect', 'start', 'prompt', 'send']) assert.ok(await page.isDisabled('#' + id));
	assert.equal(await page.textContent('#status'), 'not connected');
	console.log('PASS  Forget disconnects and clears the active page');
	// Deliberately route the revoke notification to our 503 stub. The running
	// device must terminate the second tab using its own pairing store.
	const { stderr } = await run('revoke', origin, '--relay', origin.replace('http:', 'ws:'));
	assert.match(stderr, /did not confirm/);
	await second.locator('#status').filter({ hasText: 'closed' }).waitFor({ timeout: 15_000 });
	assert.ok(await second.isDisabled('#start'));
	assert.deepEqual(errors, []);
	console.log('PASS  local CLI revoke disconnects an idle tab without relay confirmation');
} finally {
	up?.kill('SIGINT');
	await browser?.close();
	server.close();
	if (up && up.exitCode === null && !up.signalCode) await once(up, 'exit');
	fs.rmSync(home, { recursive: true, force: true });
}
