// The context inspector end to end (docs/PROTOCOL.md §3.16): pair a computer
// from the page, hold a turn, open the inspector and read what the model was
// given. Real relay, real `webacp`, system Chrome through playwright-core.
//
//   node tests/e2e/context.mjs <webacp> <root> [fake-agent.mjs]
//
// With the fake agent (no quota) the account is what passed through webacp.
// Set CLAUDE_ACP to the Claude Code adapter's command (`claude-agent-acp`) to
// also hold one short turn with Claude Code (a little quota): then the
// account is Claude Code's own record, checked against its digest.
//
// Env: DEMO_URL (default http://localhost:5280/app), RELAY (default
// ws://127.0.0.1:8787).
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { check, finish, sleep, testDevice } from './test-device.mjs';

const [bin, root, fake] = process.argv.slice(2);
const DEMO = process.env.DEMO_URL ?? 'http://localhost:5280/app';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8787';
const CLAUDE = process.env.CLAUDE_ACP;
const origin = new URL(DEMO).origin;

const { home, env } = testDevice('context', fake);
const configFile = path.join(home, 'config.toml');
const base = fs.readFileSync(configFile, 'utf8');
// No upkeep run, no scheduled runs: only the turns this test holds.
const rest = `${base}\n${CLAUDE ? `[[agents]]\nid = "claude"\nname = "Claude Code"\ncommand = ${JSON.stringify(CLAUDE)}\n` : ''}[memory]\nenabled = false\n[tasks]\nenabled = false\n`;
/** The page may manage this computer (it reads every item), or not. */
const configure = (manages) => fs.writeFileSync(configFile, `${manages ? `manage_origins = [${JSON.stringify(origin)}]\n` : ''}${rest}`);
configure(true);

const browser = await chromium.launch({ channel: 'chrome', headless: true });
let up;
let upLog = '';
async function start() {
	upLog = '';
	up = spawn(bin, ['up', '--relay', RELAY, '--root', root], { env, stdio: ['ignore', 'ignore', 'pipe'] });
	up.stderr.on('data', (d) => (upLog += d));
	for (let i = 0; i < 150 && !upLog.includes('connected to the relay'); i++) await sleep(100);
}
async function stop() {
	if (!up) return;
	const gone = new Promise((r) => up.once('exit', r));
	up.kill();
	await gone;
	up = undefined;
}

/** A browser of its own, paired with the computer, talking to `agent`. */
async function pairedPage(agent) {
	const context = await browser.newContext({ locale: 'en-US' });
	await context.addInitScript(([relay, agent]) => {
		localStorage.setItem('webacp.relay', relay);
		localStorage.setItem('webacp.agent', agent);
	}, [RELAY, agent]);
	const page = await context.newPage();
	await page.goto(DEMO);
	await page.getByRole('button', { name: 'Connect your computer' }).click();
	const code = (await page.locator('.waiting strong').textContent({ timeout: 15000 }))?.trim() ?? '';
	const paired = spawnSync(bin, ['pair', code, '--relay', RELAY, '--yes'], { env, encoding: 'utf8', input: '' });
	check(paired.status === 0, `${agent}: the computer pairs with the page`, paired.stderr.slice(-300));
	return page;
}

async function say(page, words, answer, wait = 30000) {
	const box = page.locator('textarea').first();
	await box.waitFor({ timeout: 30000 });
	for (let i = 0; i < 120 && !(await box.isEnabled().catch(() => false)); i++) await sleep(500);
	await box.fill(words);
	await box.press('Enter');
	await page.getByText(answer, { exact: true }).first().waitFor({ timeout: wait }).catch(() => {});
	return page.getByText(answer, { exact: true }).first().isVisible().catch(() => false);
}

const panel = (page) => page.locator('aside.context');
async function openInspector(page) {
	await page.getByRole('button', { name: 'Inspect context' }).click();
	await panel(page).locator('.evidence').waitFor({ timeout: 30000 });
}
/** The names of the authors the overview lists, in order. */
const authors = (page) => panel(page).locator('.group-name').allTextContents();
/** Open the first item of a kind in the "In order" list; the text shown for it. */
async function read(page, kind) {
	await panel(page).getByRole('tab', { name: 'In order' }).click();
	// Everything: by default what the person and the model said is left out.
	const unseen = panel(page).getByRole('button', { name: 'Leave out what you and the model said' });
	if ((await unseen.getAttribute('aria-pressed')) === 'true') await unseen.click();
	const row = panel(page).locator('.row', { has: page.locator('.row-kind', { hasText: kind }) }).first();
	await row.waitFor({ timeout: 10000 });
	await row.click();
	await panel(page).locator('.detail').waitFor();
	const text = panel(page).locator('.detail pre');
	// Not the "reading…" line: what stands in the text's place.
	const note = panel(page).locator('.detail-body > .note:not([role="status"])');
	await Promise.race([text.waitFor({ timeout: 15000 }), note.waitFor({ timeout: 15000 })]).catch(() => {});
	const shown = (await text.count()) ? await text.textContent() : null;
	const said = (await note.count()) ? await note.first().textContent() : '';
	await panel(page).getByRole('button', { name: 'Back', exact: true }).click();
	return { text: shown, note: said ?? '' };
}
const shot = (page, name) => page.screenshot({ path: path.join(home, `${name}.png`) }).catch(() => {});
const ledgers = () => {
	const apps = path.join(home, 'apps');
	const out = [];
	for (const app of fs.existsSync(apps) ? fs.readdirSync(apps) : []) {
		const dir = path.join(apps, app, '.webacp', 'context');
		for (const file of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
			out.push(...fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n').map((line) => JSON.parse(line)));
		}
	}
	return out;
};

try {
	await start();
	check(upLog.includes('connected to the relay'), 'the computer connects to the relay', upLog.slice(-300));

	// ---- An agent that records nothing: what passed through webacp ------------
	const page = await pairedPage('fake');
	check(await say(page, 'hello from the context test', 'done'), 'fake: a turn is held');
	await openInspector(page);
	const evidence = (await panel(page).locator('.evidence').textContent()) ?? '';
	check(evidence.includes('Only what passed through webacp'), 'fake: the account says it is only what passed through webacp', evidence.slice(0, 160));
	check(!evidence.includes('may not read'), 'fake: a page that may manage the computer reads everything');
	const who = await authors(page);
	check(['webacp (this computer)', 'This app', 'You', 'The model'].every((name) => who.includes(name)), 'fake: the device, the app, the person and the model are told apart', who.join(' | '));
	check(!who.includes('Installed on your computer'), 'fake: nothing is claimed about what the agent adds by itself', who.join(' | '));

	// What the device adds itself is in no message of the record: it is shown, as the device's.
	const added = await read(page, 'Added by webacp');
	check(!!added.text?.startsWith('<webacp-context>'), 'fake: the rules the device put in front of the first prompt are shown', (added.text ?? added.note).slice(0, 120));
	const mine = await read(page, 'Your message');
	check(mine.text?.trim() === 'hello from the context test', 'fake: the person\'s words are theirs', (mine.text ?? '').slice(0, 80));
	const tools = await read(page, 'Tool definition');
	check(!!tools.text && tools.text.length > 20, 'fake: a page tool\'s definition is shown', (tools.text ?? tools.note).slice(0, 80));
	const wrote = ledgers().map((line) => line.what);
	check(wrote.includes('offer') && wrote.includes('context'), 'fake: the device wrote down what it gave the agent itself', wrote.join(','));
	await shot(page, 'fake');

	// The computer restarts (its agent is gone): the conversation's context is still there to read.
	await panel(page).getByRole('tab', { name: 'Overview' }).click();
	await stop();
	await start();
	const again = panel(page).getByRole('button', { name: 'Read again' });
	for (let i = 0; i < 60 && !(await again.isEnabled().catch(() => false)); i++) await sleep(500);
	await again.click().catch(() => {});
	await panel(page).locator('.evidence').waitFor({ timeout: 20000 }).catch(() => {});
	check((await panel(page).locator('.evidence').count()) === 1, 'fake: after the computer restarts the context is read again', ((await panel(page).textContent()) ?? '').slice(0, 300));
	await shot(page, 'fake-restarted');

	// ---- What is there conversation after conversation, and what the person looked at ----
	const sources = (name) => panel(page).locator('.row', { has: page.locator('.row-title', { hasText: name }) });
	await panel(page).getByRole('tab', { name: 'Sources' }).click();
	await panel(page).locator('.standing').waitFor({ timeout: 15000 });
	check(((await panel(page).locator('.standing').textContent()) ?? '').includes('None has been looked at yet'), 'sources: at first none has been looked at');
	const listed = await panel(page).locator('.body .row').count();
	check(listed >= 3 && (await sources('show_widget').count()) === 1, 'sources: the app\'s tools and instructions are listed one by one', `${listed}`);
	await panel(page).getByRole('button', { name: 'Mark all as looked at' }).click();
	await panel(page).locator('.standing', { hasText: 'Nothing is new' }).waitFor({ timeout: 15000 }).catch(() => {});
	check((await panel(page).locator('.state.reviewed').count()) === listed, 'sources: marked, all of them are looked at', `${await panel(page).locator('.state.reviewed').count()} of ${listed}`);
	const book = path.join(home, 'context-reviewed.json');
	check(fs.existsSync(book) && Object.keys(JSON.parse(fs.readFileSync(book, 'utf8'))).some((space) => space.startsWith('app:')), 'sources: the computer keeps what was looked at');

	// One taken back: it is the one thing new since.
	await sources('show_widget').click();
	await panel(page).getByRole('button', { name: 'Take that back' }).click();
	await panel(page).getByRole('button', { name: 'I have looked at it' }).waitFor({ timeout: 15000 });
	await panel(page).getByRole('button', { name: 'Back', exact: true }).click();
	check(((await panel(page).locator('.standing').textContent()) ?? '').includes('0 changed, 1 new'), 'sources: what is new since the person looked is said', ((await panel(page).locator('.standing').textContent()) ?? '').slice(0, 120));
	const mark = page.getByRole('button', { name: 'Inspect context' }).locator('.count');
	check((await mark.textContent().catch(() => '')) === '1', 'sources: the way in shows how many');
	await shot(page, 'fake-sources');
	check(await say(page, 'ECHO<<again>>ECHO', 'again'), 'fake: another turn');
	await sleep(1500);
	check((await mark.textContent().catch(() => '')) === '1', 'sources: after a turn the count is asked again and still stands');

	// ---- Another app's conversation, from a page that may manage the computer --------
	await panel(page).getByRole('button', { name: 'Other apps' }).click();
	const thisApp = panel(page).locator('.row.plain', { hasText: origin });
	await thisApp.waitFor({ timeout: 15000 });
	await thisApp.click();
	const held = panel(page).locator('.row.plain', { hasText: 'hello from the context test' });
	await held.waitFor({ timeout: 15000 });
	await held.click();
	await panel(page).locator('.elsewhere').waitFor({ timeout: 15000 });
	await panel(page).locator('.evidence').waitFor({ timeout: 15000 });
	check(((await panel(page).locator('.elsewhere').textContent()) ?? '').includes(origin), 'elsewhere: an app\'s conversation is opened by its folder');
	await panel(page).getByRole('button', { name: 'Back to this conversation' }).click();
	await panel(page).locator('.elsewhere').waitFor({ state: 'detached', timeout: 15000 });

	// The same page, no longer one that may manage the computer.
	await stop();
	configure(false);
	await start();
	for (let i = 0; i < 60 && !(await again.isEnabled().catch(() => false)); i++) await sleep(500);
	await again.click().catch(() => {});
	await panel(page).locator('.evidence', { hasText: 'may not read' }).waitFor({ timeout: 30000 }).catch(() => {});
	await panel(page).getByRole('tab', { name: 'Sources' }).click();
	await panel(page).locator('.standing').waitFor({ timeout: 15000 });
	check((await panel(page).getByRole('button', { name: 'Mark all as looked at' }).count()) === 0 && ((await panel(page).locator('.standing').textContent()) ?? '').includes('done on webacp.dev'), 'sources: a page that may not manage the computer cannot mark them');
	check((await panel(page).getByRole('button', { name: 'Other apps' }).count()) === 0, 'elsewhere: nor look at other apps');
	await stop();
	configure(true);
	await start();

	// ---- Claude Code: its own record, checked ------------------------------------
	if (CLAUDE) {
		const claude = await pairedPage('claude');
		check(await say(claude, 'What is 17 + 25? Reply with just the number.', '42', 180000), 'claude: a turn is held');
		await sleep(1500);
		await openInspector(claude);
		const said = (await panel(claude).locator('.evidence').textContent()) ?? '';
		check(said.includes('Complete.') && said.includes('checked against the digest'), 'claude: the account is its own record, checked against its digest', said.slice(0, 200));
		const whom = await authors(claude);
		check(['Claude Code', 'webacp (this computer)', 'This app', 'You', 'The model'].every((name) => whom.includes(name)), 'claude: every author is told apart', whom.join(' | '));
		const total = (await panel(claude).locator('.sum .big').textContent()) ?? '';
		check(/\d/.test(total) && ((await panel(claude).locator('.sum').textContent()) ?? '').includes('as the model counted them'), 'claude: the size is what the model counted', total);
		const system = await read(claude, 'System prompt');
		check(!!system.text && system.text.length > 20, 'claude: the system prompt can be read', (system.text ?? system.note).slice(0, 100));
		const device = await read(claude, 'Added by webacp');
		check(!!device.text?.includes('<webacp-context>'), 'claude: what the device added is found in the agent\'s own record', (device.text ?? device.note).slice(0, 100));
		const asked = await read(claude, 'Your message');
		check(!!asked.text?.includes('17 + 25'), 'claude: the person\'s words are theirs in the agent\'s record', (asked.text ?? asked.note).slice(0, 100));
		await panel(claude).getByRole('tab', { name: 'Sources' }).click();
		await panel(claude).locator('.standing').waitFor({ timeout: 15000 });
		const kinds = await panel(claude).locator('.body .row .row-kind').allTextContents();
		check(kinds.filter((kind) => kind.startsWith('Skill')).length > 1 && kinds.some((kind) => kind.startsWith('Instruction file')), 'claude: each skill and each instruction file is a source of its own', `${kinds.length} sources`);
		await shot(claude, 'claude-sources');
		await panel(claude).getByRole('tab', { name: 'Overview' }).click();
		await shot(claude, 'claude');

		// The same page, no longer one that may manage the computer: names and
		// sizes, not the text of what the agent and the person's files added.
		await stop();
		configure(false);
		await start();
		await claude.getByRole('button', { name: 'Read again' }).waitFor();
		for (let i = 0; i < 60 && !(await panel(claude).getByRole('button', { name: 'Read again' }).isEnabled().catch(() => false)); i++) await sleep(500);
		await panel(claude).getByRole('button', { name: 'Read again' }).click();
		await panel(claude).locator('.evidence', { hasText: 'may not read' }).waitFor({ timeout: 30000 }).catch(() => {});
		check(((await panel(claude).locator('.evidence').textContent()) ?? '').includes('may not read'), 'claude: a page that may not manage the computer is told it gets a summary');
		const locked = await read(claude, 'System prompt');
		check(locked.text === null && locked.note.includes('may not read this text'), 'claude: it cannot read the system prompt', locked.text?.slice(0, 60) ?? locked.note.slice(0, 120));
		const still = await read(claude, 'Your message');
		check(!!still.text?.includes('17 + 25'), 'claude: it still reads what it sent itself');
		await shot(claude, 'claude-summary');
	}
} catch (error) {
	check(false, 'the test ran to the end', `${error?.stack ?? error}`.slice(0, 600));
} finally {
	await stop();
	await browser.close();
	console.log(`screenshots and the device's folder: ${home}`);
}
finish();
