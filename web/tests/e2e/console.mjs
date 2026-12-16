// The integrated console inside /app (webacp DESIGN.md §16): visiting /console
// redirects to /app?panel=console; signing in with the wallet opens the computer
// and the Console (Agents) dialog, signs an agent in (link, one-time code,
// pasted code), installs one, sets an API key, checks Settings (membership &
// this browser), opens the dockable Terminal drawer, and restarts webacp.
//
//   node tests/e2e/console.mjs <webacp> <root> <webacp>/tests/e2e
//
// A relay that trusts the stand-in sub3:
//   (cd crates/webacp-relay && npx wrangler dev --port 8787 --var GITHUB_REPO:local/webacp --var SUB3:http://127.0.0.1:8799)
// The web site: npm run build && npx wrangler dev --port 5281 (CONSOLE_URL to change).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { check, sleep } from './test-device.mjs';
import { runWallet, SUB3 } from './test-wallet.mjs';

const [bin, root, here] = process.argv.slice(2);
const fake = `${here}/fake-agent.mjs`;
const fakeLogin = `${here}/fake-login.mjs`;
const CONSOLE = process.env.CONSOLE_URL ?? 'http://localhost:5280/console';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8787';
const str = JSON.stringify;

// --- the computer ---
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-console-'));
const loginFile = path.join(home, 'fake-login-done');
fs.writeFileSync(
	path.join(home, 'config.toml'),
	`auto_update = false
apps_dir = ${str(path.join(home, 'apps'))}
manage_origins = [${str(new URL(CONSOLE).origin)}]
[[agents]]
id = "fake"
name = "Fake Agent"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(path.join(home, 'agent.jsonl'))} }
login = ["node", ${str(fakeLogin)}]
status = ["node", ${str(fakeLogin)}, "status"]
keys = ["FAKE_API_KEY"]
[[agents]]
id = "later"
name = "Later Agent"
command = "later-agent-not-here"
install = "echo fetching it; sleep 1; echo done"
[account]
sub3 = ${str(SUB3)}
chain_id = 5042
rpc = "http://127.0.0.1:9"
`
);

const until = async (what, ms = 20000) => {
	for (let i = 0; i < ms / 250; i++) {
		if (await what().catch(() => false)) return true;
		await sleep(250);
	}
	return false;
};

await runWallet({ bin, root, home, relay: RELAY, url: CONSOLE, loginFile }, async ({ page, shot, log }) => {
	const dialog = page.getByRole('dialog');
	const dialogText = () => dialog.innerText().catch(() => '');
	await dialog.waitFor({ timeout: 20000 }).catch(() => {});
	check(
		await until(async () => {
			const txt = await dialogText();
			return txt.includes('Fake Agent') && txt.includes('Needs sign-in');
		}),
		'the console redirects to /app, connects and opens the Agents console',
		await dialogText()
	);
	await shot('computer');

	// Verify Account tab shows membership and this browser, then switch back to Agents.
	await dialog.getByRole('tab', { name: 'Account' }).click();
	check(await until(async () => (await dialogText()).includes('Free until')), 'with the free week', await dialogText());
	check(await until(async () => (await dialogText()).includes('this one')), 'it sees its own browser among those let in', await dialogText());
	await dialog.getByRole('tab', { name: 'Agents' }).click();

	// Sign the fake agent in: link and code shown, the pasted code finishes it.
	const fakeRow = dialog.locator('.agents li', { hasText: 'Fake Agent' });
	await fakeRow.getByRole('button', { name: 'Sign in' }).click();
	check(await until(async () => (await fakeRow.innerText()).includes('ABCD-EFGH')), 'the sign-in shows the one-time code', await fakeRow.innerText());
	check((await fakeRow.locator('a').first().getAttribute('href')) === 'https://login.example/device?flow=test', 'and the link to open');
	await shot('signing-in');
	await fakeRow.locator('.paste-row input').fill('good-code');
	await fakeRow.getByRole('button', { name: 'Send' }).click();
	check(
		await until(async () => {
			const txt = await fakeRow.innerText();
			return txt.includes('Signed in') && !txt.includes('Needs sign-in');
		}),
		'the pasted code signs it in',
		await fakeRow.innerText()
	);

	// Check: it starts. Configure -> Try it: it answers (the fake agent says "done").
	await fakeRow.getByRole('button', { name: 'Check' }).click();
	check(await until(async () => (await fakeRow.innerText()).includes('It starts')), 'Check starts the agent and says so', await fakeRow.innerText());
	await fakeRow.getByRole('button', { name: 'Configure' }).click();
	await fakeRow.getByRole('button', { name: 'Try it' }).click();
	check(await until(async () => (await fakeRow.innerText()).includes('It works') && (await fakeRow.innerText()).includes('done')), 'Try it sends one message and shows the reply', await fakeRow.innerText());

	// Install the other one.
	const laterRow = dialog.locator('.agents li', { hasText: 'Later Agent' });
	await laterRow.getByRole('button', { name: 'Install' }).click();
	check(await until(async () => (await laterRow.innerText()).includes('Installed.')), 'an install runs and says so', await laterRow.innerText());

	// An API key.
	await fakeRow.getByRole('button', { name: 'API key' }).click();
	await fakeRow.locator('form.key-form input').fill('sk-console-test');
	await fakeRow.getByRole('button', { name: 'Save' }).click();
	check(await until(async () => (await fakeRow.innerText()).includes('API key set')), 'an API key is set', await fakeRow.innerText());
	const secrets = JSON.parse(fs.readFileSync(path.join(home, 'secrets.json'), 'utf8'));
	check(secrets.fake?.FAKE_API_KEY === 'sk-console-test', 'and kept on the computer');

	// goose on Claude Code's sign-in (Claude Code is signed in on this computer).
	const gooseRow = dialog.locator('.agents li', { hasText: 'goose' });
	await gooseRow.getByRole('button', { name: 'Configure' }).click();
	const useClaude = gooseRow.getByRole('button', { name: "Use Claude Code's sign-in" });
	if (await useClaude.isEnabled().catch(() => false)) {
		await useClaude.click();
		check(await until(async () => (await gooseRow.innerText()).includes('Using Claude Code')), 'goose can use Claude Code\'s sign-in', await gooseRow.innerText());
		await gooseRow.getByRole('button', { name: 'Stop using it' }).click();
		check(await until(async () => !(await gooseRow.innerText()).includes('Using Claude Code')), 'and stop using it');
	} else console.log('SKIP  goose: Claude Code is not signed in on this computer');

	// A terminal: opens dockable drawer, type a command, see its output.
	await dialog.getByRole('button', { name: 'Open Terminal' }).click();
	const screen = page.locator('.terminal .xterm-rows');
	check(await until(async () => (await screen.innerText()).trim().length > 0), 'a terminal opens on the computer', await page.locator('.terminal').innerText().catch(() => ''));
	await page.locator('.terminal .xterm-helper-textarea').focus();
	await page.keyboard.type('echo console-$((6*7))');
	await page.keyboard.press('Enter');
	check(await until(async () => (await screen.innerText()).includes('console-42')), 'a command typed there runs on the computer', (await screen.innerText()).slice(-300));
	await shot('terminal');
	await page.locator('.terminal').getByRole('button', { name: 'Close' }).click();
	await shot('managed');

	// Restart: re-open Console and click Restart webacp; the computer goes away and comes back.
	await page.getByRole('button', { name: 'Console' }).first().click();
	await dialog.waitFor();
	await dialog.getByRole('button', { name: 'Restart webacp' }).click();
	check(await until(async () => (await dialogText()).includes('Restarting')), 'restart is asked', await dialogText());
	check(await until(async () => log().split('connected to the relay').length > 2, 30000), 'webacp restarts on the computer', log().slice(-400));
});
