// Signing in with a wallet, from the page (webacp PROTOCOL.md §2.8): the
// computer signed in with `webacp login`, the page signs in with the same
// wallet and reaches it without a pairing code; Settings lists the browser
// and can revoke; after the free week the page says where to become a
// member. A stand-in sub3 (its sign-in pop-up, token keys, memberships)
// signs with Foundry's `cast`; the fake agent spends no quota.
//
//   node tests/e2e/account.mjs <webacp> <root> <fake-agent.mjs>
//
// The relay must trust the stand-in sub3, with a short free week:
//   (cd crates/webacp-relay && npx wrangler dev --port 8797 --var GITHUB_REPO:local/webacp \
//      --var SUB3:http://127.0.0.1:8799 --var SUB3_PRODUCT:webacp/test --var TRIAL_MS:45000 --var ACCESS_TTL_MS:500)
// Env: DEMO_URL (default http://localhost:5280/demo), RELAY (default ws://127.0.0.1:8797).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentLog, check, sleep } from './test-device.mjs';
import { address, members, owner, runWallet, SUB3, token } from './test-wallet.mjs';

const [bin, root, fake] = process.argv.slice(2);
const DEMO = process.env.DEMO_URL ?? 'http://localhost:5280/app';
const RELAY = process.env.RELAY ?? 'ws://127.0.0.1:8797';
const str = JSON.stringify;

// --- the computer ---
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'webacp-demo-account-'));
const logFile = path.join(home, 'agent.jsonl');
fs.writeFileSync(
	path.join(home, 'config.toml'),
	`auto_update = false
apps_dir = ${str(path.join(home, 'apps'))}
[memory]
agent = "fake"
[[agents]]
id = "fake"
name = "Fake"
command = "node"
args = [${str(fake)}]
env = { FAKE_AGENT_LOG = ${str(logFile)} }
[account]
sub3 = ${str(SUB3)}
chain_id = 5042
rpc = "http://127.0.0.1:9"
`
);
const prompts = () => agentLog(logFile).filter((e) => 'text' in e && !e.upkeep);

await runWallet({ bin, root, home, relay: RELAY, url: DEMO }, async ({ page, shot }) => {
	const box = page.locator('textarea').first();
	await box.waitFor({ timeout: 30000 }).catch(() => {});
	for (let i = 0; i < 60 && !(await box.isEnabled().catch(() => false)); i++) await sleep(500);
	check(await box.isEnabled().catch(() => false), 'the page signs in and reaches the computer, no pairing code', await page.locator('body').innerText().catch(() => ''));
	await shot('signed-in');

	const words = 'hello through the wallet sign-in';
	await box.fill(words);
	await box.press('Enter');
	for (let i = 0; i < 60 && !prompts().some((p) => p.text.includes(words)); i++) await sleep(500);
	check(prompts().some((p) => p.text.includes(words)), 'the agent gets the message');
	const grants = JSON.parse(fs.readFileSync(path.join(home, 'grants.json'), 'utf8'));
	check(grants.length === 1 && grants[0].origin === new URL(DEMO).origin && /Chrome/.test(grants[0].label), 'the computer remembers this browser, by its label', str(grants));

	await page.getByRole('button', { name: 'Settings' }).click();
	await page.getByRole('tab', { name: 'Account' }).click();
	const panel = page.locator('section.account');
	await panel.getByText('this one').waitFor({ timeout: 10000 }).catch(() => {});
	const shown = await panel.innerText().catch(() => '');
	check(shown.toLowerCase().includes(owner.slice(0, 6)) && shown.includes('this one') && /Free until/.test(shown), 'Settings shows the wallet, the free week and this browser', shown);
	await shot('settings');

	// After the free week: the page says where to become a member; paying lets it back in.
	const left = (await (await fetch(`${RELAY.replace(/^ws/, 'http')}/v1/devices`, { headers: { Authorization: `Bearer ${token(new URL(DEMO).origin, Math.floor(Date.now() / 1000))}`, Origin: new URL(DEMO).origin } })).json()).account?.trialEnds - Date.now();
	if (left > 0) await sleep(left + 1500);
	await page.reload();
	const banner = page.locator('section.upgrade');
	await banner.waitFor({ timeout: 20000 }).catch(() => {});
	check(await banner.isVisible().catch(() => false), 'after the free week the page says to become a member', await page.locator('body').innerText().catch(() => ''));
	check(
		((await banner.getByRole('link', { name: /Become a member/ }).getAttribute('href').catch(() => '')) ?? '').startsWith(SUB3) && !(await box.isVisible().catch(() => false)),
		'it is a page of its own: the way to pay, no message box that cannot send'
	);
	await shot('upgrade');
	members.add(owner);
	await sleep(1000);
	await banner.getByRole('button', { name: 'reconnect now' }).click().catch(() => {});
	for (let i = 0; i < 60 && !(await box.isEnabled().catch(() => false)); i++) await sleep(500);
	check(await box.isEnabled().catch(() => false) && !(await banner.isVisible().catch(() => false)), 'a member gets back in');

	// Signing out in the page leaves the computer out of the list.
	await page.getByRole('button', { name: 'Settings' }).click().catch(() => {});
	await page.getByRole('tab', { name: 'Account' }).click().catch(() => {});
	await page.locator('section.account').getByRole('button', { name: 'Sign out' }).click();
	await page.getByRole('button', { name: 'Sign in with your wallet' }).first().waitFor({ timeout: 10000 }).catch(() => {});
	check(await page.getByRole('button', { name: 'Sign in with your wallet' }).first().isVisible().catch(() => false), 'signing out in the page drops the computer from it');
});
