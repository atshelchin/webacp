// The demo end to end: pair a computer from the page, chat with an agent,
// get the conversation back after a reload. Real relay, real `webacp`, a fake
// agent (webacp's tests/e2e/fake-agent.mjs): no quota spent. System Chrome,
// headless, through playwright-core.
//
//   node tests/e2e/demo.mjs <webacp> <root> <fake-agent.mjs>
//
// Env: DEMO_URL (default http://localhost:5280/demo, `npx wrangler dev --port
// 5281` after `npm run build`), RELAY (default ws://127.0.0.1:8797).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [bin, root, fake] = process.argv.slice(2);
const DEMO = process.env.DEMO_URL ?? 'http://localhost:5280/demo';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8797';
let failures = 0;
const check = (ok, what, extra = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && extra !== '' ? `  (${extra})` : ''}`);
	if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-demo-'));
const logFile = path.join(home, 'agent.jsonl');
const str = JSON.stringify;
fs.writeFileSync(
	path.join(home, 'config.toml'),
	`apps_dir = ${str(path.join(home, 'apps'))}
[memory]
agent = "fake"
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(logFile)} }
`
);
const env = { ...process.env, WEBACP_HOME: home, RUST_LOG: 'webacp=info' };
const logged = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const prompts = () =>
	fs.existsSync(logFile)
		? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => 'text' in e && !e.upkeep)
		: [];

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext();
await context.addInitScript(({ relay }) => {
	localStorage.setItem('webacp.relay', relay);
	localStorage.setItem('webacp.agent', 'fake');
}, { relay: RELAY });
// Anything the page's policy refuses (scripts/headers.mjs, on a built site): there should be nothing.
await context.addInitScript(() => {
	window.__refused = [];
	addEventListener('securitypolicyviolation', (e) => window.__refused.push(`${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`));
});
const page = await context.newPage();
const shot = (name) => page.screenshot({ path: path.join(home, `${name}.png`) }).catch(() => {});
let up;
try {
	const loaded = await page.goto(DEMO);
	check(loaded?.ok() && new URL(page.url()).pathname === '/demo', 'the demo is served at /demo', page.url());

	await page.getByRole('button', { name: 'Connect your computer' }).click();
	const code = (await page.locator('.waiting strong').textContent({ timeout: 15000 }))?.trim() ?? '';
	check(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code), 'the page shows a pairing code', code);
	const paired = spawnSync(bin, ['pair', code, '--relay', RELAY, '--yes'], { env, encoding: 'utf8', input: '' });
	check(paired.status === 0, 'the computer pairs with it', paired.stderr.slice(-300));

	up = spawn(bin, ['up', '--root', root], { env, stdio: ['ignore', 'ignore', 'pipe'] });
	let upLog = '';
	up.stderr.on('data', (d) => (upLog += d));
	for (let i = 0; i < 100 && !upLog.includes('connected to the relay'); i++) await sleep(100);

	const box = page.locator('textarea').first();
	await box.waitFor({ timeout: 30000 });
	const words = 'hello from the demo test';
	for (let i = 0; i < 60 && !(await box.isEnabled().catch(() => false)); i++) await sleep(500);
	await box.fill(words);
	await box.press('Enter');
	await page.getByText('done', { exact: true }).first().waitFor({ timeout: 30000 }).catch(() => {});
	check(prompts().some((p) => p.text.includes(words)), 'the agent got the message', str(prompts().map((p) => p.text.slice(-80))));
	check(await page.getByText('done', { exact: true }).first().isVisible().catch(() => false), 'its answer shows in the page');

	// What the page draws itself, under its policy (no eval: formula.ts): a graph and a diagram.
	const graph = { functions: [{ fn: 'a*x^2+b' }, { implicit: 'y^2-x^3-7' }], params: [{ name: 'a', min: -2, max: 2, value: 1 }, { name: 'b', min: -2, max: 2, value: 0 }] };
	await box.fill(`ECHO<<Here:\n\n\`\`\`graph\n${str(graph)}\n\`\`\`\n\n\`\`\`mermaid\ngraph TD\n  A[Start] --> B[End]\n\`\`\`\n>>ECHO`);
	await box.press('Enter');
	await page.locator('.plot svg path.line').first().waitFor({ timeout: 30000 }).catch(() => {});
	const curves = await page.locator('.plot svg path.line').evaluateAll((paths) => paths.filter((p) => (p.getAttribute('d') ?? '').length > 20).length);
	check(curves >= 2, 'a graph from the agent draws (a curve and an implicit one)', `${curves}`);
	await page.locator('figure.diagram svg').first().waitFor({ timeout: 20000 }).catch(() => {});
	check((await page.locator('figure.diagram svg').count()) >= 1, 'and a diagram');
	const refused = await page.evaluate(() => window.__refused);
	check(refused.length === 0, 'nothing the page does is refused by its policy', str(refused));

	// The coaching the demo brings (src/lib/demo/coach/coach.ts), sent with _webacp/workspace/setup.
	const told = prompts().find((p) => p.text.includes(words))?.text ?? '';
	check(told.includes("The app's own rules for this folder:") && told.includes('Before planning a goal, profile it with the person'), 'the agent is told the demo\'s goal loop', told.slice(0, 200));
	const apps = path.join(home, 'apps');
	const folder = fs.existsSync(apps) ? fs.readdirSync(apps).map((f) => path.join(apps, f)).find((f) => fs.existsSync(path.join(f, 'AGENTS.md'))) : undefined;
	const made = ['goals/README.md', 'goals/PROBLEMS.md', 'proposals/README.md', 'business/GUIDE.md', 'business/rules.md', '.webacp/setup.json'];
	check(!!folder && made.every((f) => fs.existsSync(path.join(folder, f))), 'its guides are in the app folder', made.filter((f) => !folder || !fs.existsSync(path.join(folder, f))).join(', '));

	await page.reload();
	await page.getByText(words).first().waitFor({ timeout: 20000 }).catch(() => {});
	check(await page.getByText(words).first().isVisible().catch(() => false), 'after a reload the conversation is still there');

	// Once the page is gone the device keeps its agent 5 minutes for it to come back (RESUME_GRACE), then ends it;
	// the upkeep goes over the conversation 15 seconds later. About six minutes.
	await page.close();
	const asked = () => logged().filter((e) => e.file);
	for (let i = 0; i < 420 && asked().length < 5; i++) await sleep(1000);
	const upkeep = logged().find((e) => e.upkeep)?.text ?? '';
	check(upkeep.includes('2. Goals (goals/README.md says how)') && upkeep.includes('memory/, goals/, proposals/ only'), 'the upkeep does the demo\'s goal loop', upkeep.slice(-400));
	const answers = Object.fromEntries(asked().map((e) => [e.file, e.allowed]));
	check(str(answers) === str({ 'memory/person.md': true, 'lists/books.md': false, 'lists/README.md': false, 'goals/read.md': true, 'data/app.db': false }), 'and may change memory/, goals/ and proposals/ only', str(answers));
} catch (error) {
	check(false, 'the run went through', String(error).split('\n')[0]);
} finally {
	if (failures) await shot('failed');
	up?.kill('SIGINT');
	await browser.close();
	await sleep(500);
	if (failures) console.log(`kept for a look: ${home}`);
	else fs.rmSync(home, { recursive: true, force: true });
}
console.log(failures ? `${failures} FAILED` : 'all passed');
process.exit(failures ? 1 : 0);
