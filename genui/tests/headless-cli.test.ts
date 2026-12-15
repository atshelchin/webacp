// The program CLI (headless/cli.ts) run in-process (`main` with its streams replaced) against the
// fake relay over real WebSockets: arguments, where the key may come from, exit codes scripts can
// tell apart, `--json` lines, permission flags, and text from the computer neutralised.
import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CliIO, EXIT, main, neutralise, parseArgs, processIO } from '../headless/cli.ts';
import { encodeSecret, readSecret } from '../src/program-secret.ts';
import { ownerPage, ready, until, world } from './program-kit.ts';

let stops: (() => void)[] = [];
afterEach(() => {
	for (const stop of stops.splice(0).reverse()) stop();
});

async function made() {
	const { world: w, state } = await world({ server: true });
	stops.push(() => w.server.stop(true));
	const a = await ownerPage(w);
	stops.push(() => a.hub.stop());
	w.own(a.address);
	const keys = await ready(a);
	return { w, state, a, keys, secret: await keys.create('cli test', 30) };
}

/** Runs the CLI with `argv`; `key` in WEBACP_KEY unless the io says otherwise. */
async function run(argv: string[], o: { key?: string; stdin?: string[]; tty?: boolean; io?: Partial<CliIO> } = {}) {
	let stdout = '';
	let stderr = '';
	const bytes: Uint8Array[] = [];
	const input = [...(o.stdin ?? [])];
	const io: CliIO = {
		env: o.key ? { WEBACP_KEY: o.key } : {},
		argv,
		stdout: { write: (c: string | Uint8Array) => (typeof c === 'string' ? (stdout += c) : bytes.push(c)), isTTY: o.tty },
		stderr: { write: (c: string) => (stderr += c), isTTY: o.tty },
		stdin: {
			isTTY: o.tty,
			lines: () => ({ next: async () => (input.length ? { done: false, value: input.shift()! } : { done: true, value: undefined as never }) }),
			text: async () => input.join('\n'),
		},
		platform: 'darwin',
		readKeyFile: () => {
			throw new Error('no file');
		},
		onInterrupt: () => () => {},
		client: { offlineWait: 500, reconnect: false },
		...o.io,
	};
	const code = await main(io);
	return { code, stdout, stderr, bytes, lines: () => stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) };
}

describe('arguments and the key', () => {
	test('the key is never an argument; unknown options and kinds are usage errors', async () => {
		const { secret } = await made();
		const r = await run(['show', secret], { key: secret });
		expect(r.code).toBe(EXIT.usage);
		expect(r.stderr).toContain('Never give the key as an argument');
		expect(r.stderr).not.toContain(secret);
		expect((await run(['list', '--frobnicate'], { key: secret })).code).toBe(EXIT.usage);
		expect((await run(['new', '--allow', 'everything', 'hi'], { key: secret })).code).toBe(EXIT.usage);
		expect((await run(['send', 'only-an-id'], { key: secret })).code).toBe(EXIT.usage);
		expect((await run(['dance'], { key: secret })).code).toBe(EXIT.usage);
		expect((await run(['list'])).code).toBe(EXIT.usage); // no key at all
		expect(parseArgs(['new', '--agent', 'codex', '--allow', 'read,edit', 'a', 'b']).allow).toEqual(new Set(['read', 'edit']));
		expect((await run(['--help'])).code).toBe(EXIT.ok);
	});

	test('a key file readable by others is refused (Unix), one only its owner reads is used', async () => {
		const { secret } = await made();
		const dir = mkdtempSync(join(tmpdir(), 'genui-cli-'));
		stops.push(() => rmSync(dir, { recursive: true, force: true }));
		const file = join(dir, 'key');
		writeFileSync(file, `${secret}\n`);
		chmodSync(file, 0o644);
		const real = { readKeyFile: processIO().readKeyFile };
		const open = await run(['whoami', '--key-file', file], { io: real });
		expect(open.code).toBe(EXIT.key);
		expect(open.stderr).toContain('chmod 600');
		expect(open.stderr).toContain('644');
		chmodSync(file, 0o600);
		const ok = await run(['whoami', '--key-file', file], { io: real });
		expect(ok.code).toBe(EXIT.ok);
		expect(ok.stdout).toContain('Key “cli test”');
		// Windows has no such bits: not checked there.
		expect((await run(['whoami', '--key-file', 'x'], { io: { readKeyFile: () => ({ text: secret, mode: 0o644 }), platform: 'win32' } })).code).toBe(EXIT.ok);
	});

	test('whoami: what the key is, never the seed; an expired key exits 4; a malformed one 3', async () => {
		const { w, secret } = await made();
		const s = await readSecret(secret);
		const r = await run(['whoami', '--json'], { key: secret });
		expect(r.code).toBe(EXIT.ok);
		expect(r.lines()).toEqual([{ type: 'key', computer: w.device.id, relay: w.relay, app: w.pageOrigin, name: 'cli test', key: s.key, expires: s.expires, expired: false }]);
		expect(r.stdout).not.toContain(s.seed);
		expect((await run(['whoami'], { key: encodeSecret({ ...s, expires: Date.now() - 1 }) })).code).toBe(EXIT.expired);
		const bad = await run(['list'], { key: `${secret.slice(0, 30)}` });
		expect(bad.code).toBe(EXIT.key);
		expect(bad.stderr).not.toContain(s.seed);
	});
});

describe('commands', () => {
	test('info, agents, list, show (blocks as [block: title]; --json: the document)', async () => {
		const { a, secret } = await made();
		const doc = { version: 1, id: 'plan', title: 'Weekly plan', revision: 1, state: {}, root: { id: 'r', type: 'text', text: { text: 'Mon: run' } } };
		await a.c().send(`!say Here.\n!tool ui_render ${JSON.stringify({ document: doc })}`);
		const id = a.c().sessionId.peek();
		const info = await run(['info'], { key: secret });
		expect(info.code).toBe(EXIT.ok);
		expect(info.stdout).toContain('WebACP 0.9.0');
		expect(info.stdout).toContain('key “cli test”');
		expect((await run(['agents'], { key: secret })).stdout).toContain('goose\tgoose\t(not installed)');
		const list = await run(['list', '--json'], { key: secret });
		expect(list.lines().map((l) => [l.type, l.id])).toEqual([['conversation', id]]);
		const shown = await run(['show', id], { key: secret });
		expect(shown.stdout).toContain('agent: Here.\n[block: Weekly plan]');
		const json = await run(['show', id, '--json'], { key: secret });
		const agentTurn = json.lines().find((l) => l.role === 'agent');
		expect(agentTurn.items[1]).toMatchObject({ kind: 'block', title: 'Weekly plan', document: { id: 'plan', root: { type: 'text' } } });
	});

	test('new and send stream the answer; --json is one object per line; the computer\'s escapes are neutralised', async () => {
		const { secret } = await made();
		const r = await run(['new', '!say', 'hello\u001b[2J\u0007there'], { key: secret });
		expect(r.code).toBe(EXIT.ok);
		expect(r.stdout).toBe('hello␛[2J␇there\n');
		const id = /conversation (\S+)/.exec(r.stderr)![1]!;
		const j = await run(['send', id, 'again', '--json'], { key: secret });
		const lines = j.lines();
		expect(lines[0]).toMatchObject({ type: 'session', id });
		expect(lines.filter((l) => l.type === 'update').map((l) => l.update.content.text).join('')).toBe('You said: again');
		expect(lines.at(-1)).toEqual({ type: 'end', session: id, stopReason: 'end_turn' });
		const piped = await run(['new', '-'], { key: secret, stdin: ['from stdin'] });
		expect(piped.stdout).toBe('You said: from stdin\n');
	});

	test('permissions: denied when not on a terminal (and said), allowed by --allow <kind>, asked on a terminal', async () => {
		const { state, secret } = await made();
		const denied = await run(['new', '!permission edit'], { key: secret });
		expect(denied.code).toBe(EXIT.ok);
		expect(denied.stderr).toContain('Denied (edit): Write notes.md');
		expect(state.permissionAnswers.at(-1)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
		await run(['new', '--allow', 'edit', '!permission edit'], { key: secret });
		expect(state.permissionAnswers.at(-1)).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
		await run(['new', '--allow', 'read', '!permission edit'], { key: secret });
		expect(state.permissionAnswers.at(-1)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
		const asked = await run(['new', '!permission edit'], { key: secret, tty: true, stdin: ['y'] });
		expect(asked.stderr).toContain('Allow once? [y/N]');
		expect(state.permissionAnswers.at(-1)).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
		const json = await run(['new', '!permission edit', '--json'], { key: secret });
		expect(json.lines().find((l) => l.type === 'permission')).toEqual({ type: 'permission', title: 'Write notes.md', kind: 'edit', decision: 'deny' });
	});

	test('chat: line by line until /quit', async () => {
		const { secret } = await made();
		const r = await run(['chat'], { key: secret, stdin: ['one', '', 'two', '/quit'] });
		expect(r.code).toBe(EXIT.ok);
		expect(r.stdout).toBe('You said: one\nYou said: two\n');
	});

	test("files, write, read in the app's folder; bytes go out as bytes when piped", async () => {
		const { state, secret } = await made();
		expect((await run(['write', 'notes/a.md'], { key: secret, stdin: ['# A'] })).code).toBe(EXIT.ok);
		expect(state.written).toContainEqual({ path: 'notes/a.md', content: '# A' });
		expect((await run(['files'], { key: secret })).stdout).toContain('a.md\t3');
		state.files.set(`${state.workspace}/notes/a.md`, { mime: 'text/markdown', text: '# A\u001b[0m' });
		expect((await run(['read', 'notes/a.md'], { key: secret })).stdout).toBe('# A\u001b[0m'); // piped: exact
		expect((await run(['read', 'notes/a.md'], { key: secret, tty: true })).stdout).toBe('# A␛[0m'); // a terminal: neutralised
		state.files.set(`${state.workspace}/p.png`, { mime: 'image/png', base64: 'iVBORw0KGgo=' });
		expect(Array.from((await run(['read', 'p.png'], { key: secret })).bytes[0]!.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
	});
});

describe('exit codes', () => {
	test('revoked 5, offline 6, WebACP membership 7, refused 8, expired 4', async () => {
		const { w, a, keys, secret } = await made();
		expect((await run(['send', 'no-such-conversation', 'hi'], { key: secret })).code).toBe(EXIT.refused);
		w.setOnline(false);
		expect((await run(['list'], { key: secret })).code).toBe(EXIT.offline);
		w.setOnline(true);
		const acct = w.accountOf(a.address);
		acct.trialEnds = Date.now() - 1;
		acct.member = false;
		const upgrade = await run(['list', '--json'], { key: secret });
		expect(upgrade.code).toBe(EXIT.upgrade);
		expect(upgrade.lines()[0]).toMatchObject({ type: 'error', code: 'upgrade' });
		acct.member = null;
		const s = await readSecret(secret);
		w.programKeyOf(w.device.id, s.key)!.expires = Date.now() - 1;
		expect((await run(['list'], { key: secret })).code).toBe(EXIT.expired);
		w.programKeyOf(w.device.id, s.key)!.expires = Date.now() + 86_400_000;
		await until(() => a.c().status.peek() === 'online', 'the page back online');
		await keys.revoke(s.key);
		const revoked = await run(['list'], { key: secret });
		expect(revoked.code).toBe(EXIT.revoked);
	});

	test('revoke: this key revokes itself', async () => {
		const { secret } = await made();
		const r = await run(['revoke'], { key: secret });
		expect(r.code).toBe(EXIT.ok);
		expect((await run(['list'], { key: secret })).code).toBe(EXIT.revoked);
	});
});

test('neutralise: control characters and escape sequences become visible; newlines and tabs stay', () => {
	expect(neutralise('a\u001b]0;title\u0007b\r\nc\td\u009b31m‮evil\u007f')).toBe('a␛]0;title␇b\nc\td�31m�evil␡');
	expect(neutralise('plain 中文 text\n')).toBe('plain 中文 text\n');
	expect(neutralise('over\rwrite')).toBe('over␍write');
});
