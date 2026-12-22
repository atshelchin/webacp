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
import { testDevice, useTestAgent } from './test-device.mjs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const [bin, root, fake] = process.argv.slice(2);
const DEMO = process.env.DEMO_URL ?? 'http://localhost:5280/app';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8797';
let failures = 0;
const check = (ok, what, extra = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && extra !== '' ? `  (${extra})` : ''}`);
	if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { home, logFile, env } = testDevice('demo', fake);
const str = JSON.stringify;
const logged = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const prompts = () => logged().filter((e) => 'text' in e && !e.upkeep);

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const context = await browser.newContext();
await useTestAgent(context, RELAY);
// Anything the page's policy refuses (scripts/headers.mjs, on a built site): there should be nothing.
await context.addInitScript(() => {
	window.__refused = [];
	addEventListener('securitypolicyviolation', (e) => window.__refused.push(`${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${e.lineNumber}`));
});
const page = await context.newPage();
const routerWarnings = [];
page.on('console', (m) => {
	if (/history_api_conflict|navigation_before_start|replace_state_deprecated/.test(m.text())) routerWarnings.push(m.text());
});
const shot = (name) => page.screenshot({ path: path.join(home, `${name}.png`) }).catch(() => {});
let up;
try {
	const loaded = await page.goto(DEMO);
	check(loaded?.ok() && new URL(page.url()).pathname === '/app', 'the app is served at /app', page.url());

	await page.getByRole('button', { name: 'Connect your computer' }).click();
	const code = (await page.locator('.waiting strong').textContent({ timeout: 15000 }))?.trim() ?? '';
	check(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code), 'the page shows a pairing code', code);
	const historyLength = await page.evaluate(() => history.length);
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

	const link = new URL(page.url());
	check(new URLSearchParams(link.hash.slice(1)).has('c') && await page.evaluate(() => history.length) === historyLength,
		'the conversation link replaces the current entry without adding a Back step');
	check(!routerWarnings.length, 'conversation links use the router', routerWarnings.join(', '));

	// What the page draws itself, under its policy (no eval: formula.ts): a graph and a diagram.
	const graph = { functions: [{ fn: 'a*x^2+b' }, { implicit: 'y^2-x^3-7' }], params: [{ name: 'a', min: -2, max: 2, value: 1 }, { name: 'b', min: -2, max: 2, value: 0 }] };
	await box.fill(`ECHO<<Here:\n\n\`\`\`graph\n${str(graph)}\n\`\`\`\n\n\`\`\`mermaid\ngraph TD\n  A[Start] --> B[End]\n\`\`\`\n>>ECHO`);
	await box.press('Enter');
	await page.locator('.plot svg path.line').first().waitFor({ timeout: 30000 }).catch(() => {});
	const curves = await page.locator('.plot svg path.line').evaluateAll((paths) => paths.filter((p) => (p.getAttribute('d') ?? '').length > 20).length);
	check(curves >= 2, 'a graph from the agent draws (a curve and an implicit one)', `${curves}`);
	await page.locator('figure.diagram svg').first().waitFor({ timeout: 20000 }).catch(() => {});
	check((await page.locator('figure.diagram svg').count()) >= 1, 'and a diagram');
	await page.getByRole('button', { name: 'This page: notes, agent access, activity' }).click();
	await page.getByRole('tab', { name: 'Agent access' }).click();
	await page.getByRole('switch').first().waitFor();
	check(await page.getByRole('switch').count() > 0, 'the tools panel loads on demand');
	await page.getByRole('button', { name: 'Close', exact: true }).click();

	// Typing a number, including into an empty composer, must never grant permission.
	await box.fill('ASK_DEMO_PERMISSION');
	await box.press('Enter');
	const permission = page.getByRole('group', { name: 'Permission request' });
	await permission.waitFor({ timeout: 15000 });
	await box.press('1');
	check(await box.inputValue() === '1' && await permission.isVisible(), 'typing a digit does not answer a permission card');
	await box.fill('');
	await page.getByRole('button', { name: 'Settings', exact: true }).click();
	await page.getByRole('dialog', { name: 'Settings' }).waitFor();
	await page.keyboard.press('1');
	await page.keyboard.press('Escape');
	await page.getByRole('dialog').waitFor({ state: 'hidden' });
	await page.evaluate(() => {
		document.activeElement?.blur();
		document.body.dispatchEvent(new KeyboardEvent('keydown', { key: '1', bubbles: true, repeat: true }));
	});
	check(await permission.isVisible(), 'modal and repeated keystrokes leave permission pending');
	await page.keyboard.press('2');
	await permission.waitFor({ state: 'hidden' });
	for (let i = 0; i < 50 && !logged().some((e) => e.demoPermission); i++) await sleep(100);
	check(logged().some((e) => e.demoPermission === 'no'), 'an explicit shortcut sends only the selected response');
	const refused = await page.evaluate(() => window.__refused);
	check(refused.length === 0, 'nothing the page does is refused by its policy', str(refused));

	// The coaching the demo brings (src/lib/demo/coach/coach.ts), sent with _webacp/workspace/setup.
	const told = prompts().find((p) => p.text.includes(words))?.text ?? '';
	check(told.includes("The app's own rules for this folder:") && told.includes('Before planning a goal, profile it with the person'), 'the agent is told the demo\'s goal loop', told.slice(0, 200));
	const apps = path.join(home, 'apps');
	const folder = fs.existsSync(apps) ? fs.readdirSync(apps).map((f) => path.join(apps, f)).find((f) => fs.existsSync(path.join(f, 'AGENTS.md'))) : undefined;
	const made = ['goals/README.md', 'goals/PROBLEMS.md', 'proposals/README.md', 'business/GUIDE.md', 'business/rules.md', '.webacp/setup.json'];
	check(!!folder && made.every((f) => fs.existsSync(path.join(folder, f))), 'its guides are in the app folder', made.filter((f) => !folder || !fs.existsSync(path.join(folder, f))).join(', '));

	// bc82ab2. Check what made it to the agent and the saved guide.
	const guide = fs.readFileSync(path.join(folder, 'proposals', 'README.md'), 'utf8');
	check(told.includes('write down at once') && told.includes('what it costs their goals') &&
		told.includes('Apply it only once they approve') && told.includes('GUIDE.md grows the same way') &&
		guide.includes('Never apply it in the turn it was proposed'),
		'the agent records stated rules immediately but proposes changes for later approval');

	const proposal = path.join(folder, 'proposals', 'review.md');
	const original = '# Weekly plan\r\nStatus: open\r\nChanges: Three sessions\r\n## History\r\nStatus: unchanged\r\n';
	fs.writeFileSync(proposal, original);
	await page.reload();
	await page.getByText(words).first().waitFor({ timeout: 20000 }).catch(() => {});
	check(await page.getByText(words).first().isVisible().catch(() => false), 'after a reload the conversation is still there');

	// Change only the body after the person has opened the proposal. The
	// rejected decision must not apply to the refreshed contents.
	await page.getByRole('button', { name: 'Goals & proposals' }).click(); // the group is closed until the person opens it
	const review = page.locator('button.proposal').filter({ hasText: 'Weekly plan' });
	const panel = page.getByRole('dialog', { name: 'Weekly plan' });
	await review.waitFor();
	check(await panel.count() === 0 && !(await page.locator('nav.history').textContent()).includes('Three sessions'),
		'a proposal not opened mounts neither its body nor the decision buttons');
	await review.press('Enter');
	await panel.getByText(/Three sessions/).first().waitFor();
	const edited = original.replace('Three', 'Seven');
	fs.writeFileSync(proposal, edited);
	await panel.getByRole('button', { name: 'Approve', exact: true }).click();
	await page.getByText(/This proposal changed/).first().waitFor();
	await panel.waitFor({ state: 'detached' });
	check(true, 'an edit requires reopening the proposal before answering');
	check(fs.readFileSync(proposal, 'utf8') === edited, 'a stale decision leaves the new text intact and closes the old review');
	await review.press('Enter');
	await panel.getByText(/Seven sessions/).first().waitFor();
	await panel.getByRole('button', { name: 'Decline', exact: true }).click();
	await review.waitFor({ state: 'detached' });
	const saved = fs.readFileSync(proposal, 'utf8');
	check(saved.includes('Status: declined (') && saved.endsWith(edited.slice(edited.indexOf('Changes:'))),
		'answering the current version preserves the proposal body and line endings');

	// Pair an offline second computer. The old draft and restored history
	// belong only to the first computer, even after another device switch.
	const computer = page.getByRole('combobox', { name: 'Computer' });
	const first = await computer.inputValue();
	await page.evaluate(() => {
		window.micStops = 0;
		navigator.mediaDevices.getUserMedia = () => new Promise((resolve) => {
			window.grantMic = () => resolve({ getTracks: () => [{ stop: () => window.micStops++ }] });
		});
	});
	await page.getByRole('button', { name: 'Record a voice message' }).click();
	await page.waitForFunction(() => typeof window.grantMic === 'function');
	await box.fill('unsent draft on the first device');
	await page.getByRole('button', { name: 'Add a computer' }).click();
	const otherCode = (await page.locator('.waiting strong').textContent({ timeout: 15000 })).trim();
	await page.evaluate(() => window.grantMic());
	await page.waitForFunction(() => window.micStops > 0);
	check(await page.evaluate(() => window.micStops === 1), 'late microphone access stops after leaving the composer');
	const otherHome = path.join(home, 'other');
	fs.mkdirSync(otherHome);
	const other = spawnSync(bin, ['pair', otherCode, '--relay', RELAY, '--yes'], {
		env: { ...env, WEBACP_HOME: otherHome }, encoding: 'utf8', input: ''
	});
	check(other.status === 0, 'a second computer pairs', other.stderr.slice(-300));
	await computer.locator('option').nth(1).waitFor({ state: 'attached', timeout: 15000 });
	check(await computer.inputValue() !== first && !await page.getByText(words).first().isVisible() && await box.inputValue() === '',
		'the second computer starts with no old draft or transcript');
	await computer.selectOption(first);
	await page.getByText(words).first().waitFor({ timeout: 20000 });
	check(await box.inputValue() === '' && await computer.inputValue() === first, 'switching back restores the right transcript');

	// Once the page is gone the device keeps its agent one minute (park_minutes above), then ends it;
	// the upkeep goes over the conversation 15 seconds later.
	await page.close();
	const asked = () => logged().filter((e) => e.file);
	for (let i = 0; i < 150 && asked().length < 5; i++) await sleep(1000);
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
