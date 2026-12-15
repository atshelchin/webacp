// Keys for programs with real input in real Chrome: `bun tests/programs-run.ts [--shots <dir>]`.
// Serves tests/programs-browser.html (the app, signed in as the computer's owner) and the fake
// relay + device with program keys (tests/fake-relay.ts) on a real port, so the page connects
// over a real WebSocket with its Origin and a headless client (headless/client.ts) in this
// process connects with the key the page made, without one. Drives the page only with CDP input
// (press → a few frames → release at an element's coordinates; real keys).
// Checks: settings → Programs → the dialog; the form by keyboard (the validity radios with arrow
// keys); Create opens sub3's window inside the click; the secret shown once, selectable, Done
// clears it from the page; closing the dialog clears it too; the list (name, dates, "expires in");
// the page and the program see the same conversations; revoking (with its confirmation) lets the
// program go. Nothing secret is printed. With --shots <dir>: screenshots (light, dark, zh).
// Ports 48876 (page), 48877 (DevTools), 48878 (relay). Only the servers and the Chrome process
// started here are stopped; the temporary directory is removed.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { ProgramClient, type ProgramError } from '../headless/client.ts';
import { type Chrome, type Page, launchChrome } from './cdp.ts';
import { World, chatAgent } from './fake-relay.ts';

const TESTS = import.meta.dir;
const args = process.argv.slice(2);
const shots = args.includes('--shots') ? args[args.indexOf('--shots') + 1]! : '';
const PAGE = 48876;
const DEVTOOLS = 48877;
const RELAY = 48878;
const WALLET = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const work = mkdtempSync(join(process.env.PROGRAMS_TMP ?? tmpdir(), 'genui-programs-'));
const site = join(work, 'site');
let chrome: Chrome | null = null;
let server: ReturnType<typeof Bun.serve> | null = null;
let world: World | null = null;
const clients: ProgramClient[] = [];
async function cleanup() {
	for (const c of clients) c.close();
	await chrome?.close().catch(() => {});
	server?.stop(true);
	world?.server.stop(true);
	rmSync(work, { recursive: true, force: true });
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void cleanup().then(() => process.exit(130)));

const results: { name: string; ok: boolean; detail: string }[] = [];
async function check(name: string, fn: () => Promise<string | void>) {
	try {
		const detail = (await fn()) ?? '';
		results.push({ name, ok: true, detail });
		console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`);
	} catch (e) {
		results.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) });
		console.log(`FAIL  ${name}\n      ${e instanceof Error ? e.message : String(e)}`);
		if (shots) await page.screenshot(join(shots, `FAIL-${results.length}.png`)).catch(() => {});
	}
}
function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

let page: Page;
let T: <R = any>(expr: string) => Promise<R>;
type Box = { x: number; y: number };
const box = (selector: string) => page.waitFor<Box>(`T.box(${JSON.stringify(selector)})`, `visible ${selector}`, 8000);
const mouse = (type: string, x: number, y: number, extra: object = {}) => page.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', ...extra });
async function press(selector: string, hold = 90) {
	const b = await box(selector);
	await mouse('mouseMoved', b.x, b.y, { button: 'none' });
	await mouse('mousePressed', b.x, b.y, { buttons: 1, clickCount: 1 });
	await Bun.sleep(hold);
	await mouse('mouseReleased', b.x, b.y, { buttons: 0, clickCount: 1 });
	await Bun.sleep(60);
}
const KEYS: Record<string, [string, number]> = { ArrowRight: ['ArrowRight', 39], ArrowLeft: ['ArrowLeft', 37], Enter: ['Enter', 13], Escape: ['Escape', 27], Tab: ['Tab', 9] };
async function key(name: string, shift = false) {
	const [code, vk] = KEYS[name] ?? [name, 0];
	const text = name === 'Enter' ? '\r' : undefined;
	const modifiers = shift ? 8 : 0;
	await page.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: name, code, windowsVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) });
	await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: vk, modifiers });
	await Bun.sleep(50);
}
const type = async (text: string) => {
	await page.send('Input.insertText', { text });
	await Bun.sleep(40);
};
const shot = async (name: string) => {
	if (!shots) return;
	await Bun.sleep(250);
	await page.screenshot(join(shots, `${name}.png`));
};

let code = 1;
try {
	// The relay and the computer: accounts and program keys; the page's origin is the page server's.
	world = await new World({ port: RELAY, hostname: 'localhost', accounts: true, programKeys: true, park: true }).start();
	world.pageOrigin = `http://localhost:${PAGE}`;
	const state = chatAgent(world);
	world.own(privateKeyToAccount(WALLET).address);

	const r = await Bun.build({ entrypoints: [join(TESTS, 'programs-browser.html')], outdir: site, target: 'browser', splitting: true, naming: { entry: '[name].[ext]', chunk: '[name]-[hash].[ext]', asset: '[name]-[hash].[ext]' } });
	if (!r.success) throw new AggregateError(r.logs, r.logs.join('\n'));
	server = Bun.serve({
		port: PAGE,
		hostname: 'localhost',
		async fetch(req) {
			let path = decodeURIComponent(new URL(req.url).pathname);
			if (path.endsWith('/')) path += 'index.html';
			const file = normalize(join(site, path));
			if (!file.startsWith(site + sep) || !(await Bun.file(file).exists())) return new Response('Not found', { status: 404 });
			return new Response(Bun.file(file), { headers: { 'cache-control': 'no-store' } });
		},
	});
	chrome = await launchChrome(DEVTOOLS, work);
	console.log(`Chrome pid ${chrome.pid}, page http://localhost:${PAGE}/programs-browser.html, relay ${world.relay}`);
	page = await chrome.page();
	T = <R = any>(expr: string) => page.eval<R>(`(async () => (${expr}))()`);
	const open = async (query = '', dark = false) => {
		await page.viewport(1180, 860, dark);
		await page.goto(`http://localhost:${PAGE}/programs-browser.html?relay=${encodeURIComponent(world!.relay)}&sub3=${encodeURIComponent(world!.sub3Issuer)}${query}${dark ? '&dark=1' : ''}`);
		await page.waitFor('window.T && T.ready()', 'online by account', 20_000);
	};
	const openDialog = async () => {
		// Settings stays open under the Programs dialog: opened from the sidebar only when it is not.
		if (!(await T<number>('T.visible(".c-settings")'))) {
			await T('[...document.querySelectorAll(".c-side-row")].find((b) => b.textContent.trim() === T.s.settings).dataset.test = "settings"');
			await press('[data-test="settings"]');
		}
		await page.waitFor('T.visible(".c-settings") === 1', 'settings');
		await page.waitFor('T.visible(".c-programs-summary .g-button") === 1', 'the Programs section');
		await press('.c-programs-summary .g-button');
		await page.waitFor('T.visible(".c-programs") === 1 && T.visible(".c-programs-form") === 1', 'the Programs dialog with its form');
	};
	let secret = '';
	let pageConversation = '';

	await open();
	pageConversation = await T<string>('T.send("!say written in the page")');

	await check('settings → Programs: a line about what a key does and the button; the dialog opens with the form, focus in the name', async () => {
		await openDialog();
		const note = await T<string>('T.text(".c-programs-summary p:not([hidden])")');
		assert(/program of your own/.test(note) && note.includes('test-mac'), `note ${note}`);
		const active = await T<string>('T.active()');
		assert(active.startsWith('input.g-input.c-programs-name'), `focus ${active}`);
		const checkedDays = await T<string>('T.attr(".c-programs-days [aria-checked=true]", "data-days")');
		assert(checkedDays === '30', `preselected ${checkedDays}`);
		await shot('programs-dialog-light');
		return 'form shown, 30 days preselected';
	});

	await check('the form by keyboard: an empty name is refused before sub3; arrow keys pick 90 days; the sentence says until when', async () => {
		await key('Enter');
		await page.waitFor('T.text(".c-programs-problem")', 'the name problem');
		assert((await T<any[]>('T.popups()')).length === 0, 'sub3 was asked without a name');
		await type('Nightly report');
		await key('Tab');
		const onRadio = await T<string>('T.active()');
		assert(onRadio.startsWith('button.c-seg|30'), `focus ${onRadio}`);
		await key('ArrowRight');
		const now = await T<string>('T.attr(".c-programs-days [aria-checked=true]", "data-days")');
		assert(now === '90', `days ${now}`);
		const allows = await T<string>('T.text(".c-programs-allows")');
		const when = new Date(Date.now() + 90 * 86_400_000).getFullYear();
		assert(allows.includes('test-mac') && allows.includes('as this app, as you') && allows.includes(String(when)) && allows.includes('Anyone who gets the key can too'), allows);
		return allows;
	});

	await check('Create: sub3\'s window opens inside the click; the secret shows once, selectable, with Copy and a warning', async () => {
		await press('.c-programs-create');
		await page.waitFor('T.visible(".c-programs-secret") === 1', 'the secret', 15_000);
		const popups = await T<any[]>('T.popups()');
		assert(popups.length === 1 && popups[0].opened && popups[0].inClick && popups[0].days === 90 && popups[0].device === world!.device.id, `popup ${JSON.stringify(popups)}`);
		secret = await T<string>('T.value(".c-programs-key")');
		assert(/^wacp_sk_1_[A-Za-z0-9_-]+$/.test(secret), 'the secret string has the wrong form');
		assert((await T<boolean>('document.querySelector(".c-programs-key").readOnly')) === true, 'not read-only');
		assert((await T<string>('T.active()')).startsWith('textarea.g-input.c-programs-key'), 'focus not on the key');
		assert((await T<boolean>('(() => { const a = document.querySelector(".c-programs-key"); return a.selectionStart === 0 && a.selectionEnd === a.value.length; })()')) === true, 'not selected');
		const warn = await T<string>('T.text(".c-programs-warn")');
		assert(/not shown again/.test(warn), warn);
		assert((await T<number>('T.visible(".c-programs-copy")')) === 1, 'no copy button');
		assert((await T<number>('T.visible(".c-programs-form")')) === 0, 'the form is still there');
		const kept = await T<string[]>(`T.kept(${JSON.stringify(secret.slice(20, 60))})`);
		assert(JSON.stringify(kept) === '["DOM","a field"]' || JSON.stringify(kept) === '["a field"]', `while shown it is only in the field: ${kept}`);
		await shot('programs-secret-light');
		return 'one popup, in the click; secret only in its field';
	});

	await check('Done clears the secret from the page; the list shows the key with its dates', async () => {
		await press('.c-programs-done');
		await page.waitFor('T.visible(".c-programs-secret") === 0 && T.visible(".c-programs-form") === 1', 'back to the form');
		const kept = await T<string[]>(`T.kept(${JSON.stringify(secret.slice(20, 60))})`);
		assert(kept.length === 0, `still kept: ${kept}`);
		await page.waitFor('T.texts(".c-programs-row .c-browser-name").includes("Nightly report")', 'listed');
		const meta = await T<string>('T.text(".c-programs-row .c-browser-meta")');
		assert(/created/.test(meta) && /expires/.test(meta) && /never used/.test(meta), meta);
		return meta;
	});

	let client: ProgramClient;
	await check('a program with the key (no Origin) sees the page\'s conversation; the page sees the program\'s', async () => {
		client = await ProgramClient.connect({ key: secret, offlineWait: 5000 });
		clients.push(client);
		const list = await client.conversations();
		assert(list.some((c) => c.id === pageConversation && c.title === '!say written in the page'), `program's list ${list.map((c) => c.title).join(', ')}`);
		const turns = await client.read(pageConversation);
		assert(JSON.stringify(turns).includes('written in the page'), 'the page conversation as read by the program');
		const session = await client.start();
		const { text } = await session.send('hello from the program');
		assert(text === 'You said: hello from the program', text);
		const listed = await page.waitFor<boolean>(`T.listed(${JSON.stringify(session.id)})`, 'the page lists the program conversation', 8000);
		assert(listed, 'not listed');
		const conn = world!.conns.find((c) => c.program && !c.gone)!;
		assert(conn.origin === null && conn.app === world!.pageOrigin, `program channel origin ${conn.origin}`);
		assert(state.seen.at(-1)!.prompt[0].text.includes('APP RULES'), "the program's session did not get the app's rules");
		await press('.c-programs .g-close');
		await openDialog();
		const meta = await T<string>('T.text(".c-programs-row .c-browser-meta")');
		assert(/last used/.test(meta), meta);
		return `program conversation ${session.id}; ${meta}`;
	});

	await check('closing the dialog while the secret shows clears it too', async () => {
		await press('.c-programs-name');
		await type('Second');
		await press('.c-programs-create');
		await page.waitFor('T.visible(".c-programs-secret") === 1', 'the second secret', 15_000);
		const second = await T<string>('T.value(".c-programs-key")');
		await key('Escape');
		await page.waitFor('T.visible(".c-programs") === 0', 'closed');
		const kept = await T<string[]>(`T.kept(${JSON.stringify(second.slice(20, 60))})`);
		assert(kept.length === 0, `kept after close: ${kept}`);
		await openDialog();
		assert((await T<number>('T.visible(".c-programs-secret")')) === 0, 'the secret came back');
		await page.waitFor('T.texts(".c-programs-row .c-browser-name").length === 2', 'two keys listed');
		return 'gone after Esc';
	});

	await check('revoke with its confirmation (Cancel keeps it); the program is let go at once', async () => {
		const closed = new Promise<ProgramError | undefined>((resolve) => client.on((e) => e.type === 'status' && e.state === 'closed' && resolve(e.error)));
		const row = '.c-programs-row:has(.c-browser-name)';
		await page.waitFor(`[...document.querySelectorAll("${row}")].some((r) => r.textContent.includes("Nightly report"))`, 'the row');
		const index = await T<number>(`[...document.querySelectorAll("${row}")].findIndex((r) => r.textContent.includes("Nightly report")) + 1`);
		await press(`.c-programs-row:nth-child(${index}) .c-link`);
		await page.waitFor('T.visible(".c-confirm") === 1', 'the confirmation');
		const question = await T<string>('T.text(".c-confirm .c-dialog-text")');
		assert(question.includes('Nightly report'), question);
		await key('Enter'); // Cancel has the focus in a dangerous confirmation
		await page.waitFor('T.visible(".c-confirm") === 0', 'cancelled');
		assert((await T<string[]>('T.texts(".c-programs-row .c-browser-name")')).includes('Nightly report'), 'revoked on Cancel');
		await press(`.c-programs-row:nth-child(${index}) .c-link`);
		await page.waitFor('T.visible(".c-confirm") === 1', 'the confirmation again');
		await press('.c-confirm .g-button[data-variant="danger"]');
		await page.waitFor('!T.texts(".c-programs-row .c-browser-name").includes("Nightly report")', 'gone from the list');
		const error = await Promise.race([closed, Bun.sleep(5000).then(() => null)]);
		assert(error && (error as ProgramError).code === 'revoked', `the program: ${error ? (error as ProgramError).code : 'still connected'}`);
		await shot('programs-after-revoke-light');
		return 'program closed: revoked';
	});

	await check('an expired key is shown as expired, with Remove', async () => {
		const g = (world!.deviceGrants.get(world!.device.id) ?? []).find((x) => x.kind === 'program' && x.name === 'Second')!;
		g.expires = Date.now() - 60_000;
		await press('.c-programs .g-close');
		await openDialog();
		await page.waitFor('T.visible(".c-programs-row[data-expired]") === 1', 'expired row');
		const meta = await T<string>('T.text(".c-programs-row[data-expired] .c-browser-meta")');
		const button = await T<string>('T.text(".c-programs-row[data-expired] .c-link")');
		assert(/expired/.test(meta) && button === 'Remove', `${meta} / ${button}`);
		return meta;
	});

	await check('dark theme and Chinese: the same dialog (screenshots with --shots)', async () => {
		await open('&lang=zh', true);
		await openDialog();
		const title = await T<string>('T.text(".c-programs .g-dialog-title")');
		assert(title === '程序密钥', title);
		const allows = await T<string>('T.text(".c-programs-allows")');
		assert(allows.includes('任何拿到它的人也可以'), allows);
		await shot('programs-dialog-dark-zh');
		return title;
	});

	code = results.every((r) => r.ok) ? 0 : 1;
	console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
	const problems = page.problems.filter((p) => p.kind !== 'console' || !/favicon/.test(p.text));
	if (problems.length) {
		console.log(`page problems:\n${problems.map((p) => `  ${p.kind}: ${p.text.slice(0, 200)}`).join('\n')}`);
	}
} catch (e) {
	console.error(e);
	code = 1;
} finally {
	await cleanup();
}
process.exit(code);
