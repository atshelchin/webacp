// Opening a file the agent named (WebACP §3.12; src/chat/file-open.ts) against the fake device:
// each refusal in its own words, files with secrets (0.9), a big file read in parts on 0.9+ (progress,
// Cancel, the memory bound, a file that changes meanwhile) and left as it was on older devices.
import { describe, expect, test } from 'bun:test';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { MAX_ASSEMBLED, PART } from '../src/chat/file-open.ts';
import type { TransferItem } from '../src/chat/types.ts';
import { effect } from '../src/signal.ts';
import { holdsSecrets } from './fake-relay.ts';
import { until } from './chat-kit.ts';
import { chatFixture } from './chat-fixture.ts';

const { ready } = chatFixture('online');

const P = '/home/u/projects';
/** `n` bytes that differ from part to part. */
const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 20)) & 255);
const notices = (c: ConversationImpl) => c.items.peek().filter((i) => i.kind === 'notice') as { text: string; tone: string }[];
const transfer = (c: ConversationImpl) => c.items.peek().find((i) => i.kind === 'transfer') as TransferItem | undefined;

describe('refusals, each in its own words', () => {
	test('a file that may hold passwords or keys (0.9, -32001): said so, once, no retry; outside the shared folders, missing, a folder, no method: each its own', async () => {
		const { c, state, world } = await ready();
		state.files.set(`${P}/app/.env`, { mime: 'text/plain', text: 'TOKEN=x' });
		state.files.set(`${P}/docs`, { folder: true });
		state.files.set('/etc/hosts', { mime: 'text/plain', text: '127.0.0.1' });
		c.openFile(`${P}/app/.env`);
		await until(() => notices(c).length === 1);
		expect(notices(c)[0]).toMatchObject({ tone: 'info', text: 'Your computer never sends files that may hold passwords or keys (.env files, SSH keys, certificates and the like), so .env is not opened here.' });
		expect(state.fileReads).toHaveLength(1);
		c.openFile('/etc/hosts');
		c.openFile(`${P}/gone.txt`);
		c.openFile(`${P}/docs`);
		await until(() => notices(c).length === 4);
		expect(notices(c).slice(1).map((n) => n.text)).toEqual([
			'hosts is not in a folder your computer shares with this page, so it cannot be opened here.',
			'There is no file gone.txt on your computer (it may have moved).',
			'docs is a folder, not a file.',
		]);
		delete world.handlers['_webacp/file/read'];
		c.openFile(`${P}/a.txt`);
		await until(() => notices(c).length === 5);
		expect(notices(c).at(-1)!.text).toBe('Update webacp on your computer to open files.');
	});

	test('a line after the path is for the card, not for the computer: `:12`, `:12:3`, `#L3-L9`; a relative path is asked for as it is', async () => {
		const { c, state } = await ready();
		state.files.set(`${P}/a.ts`, { mime: 'text/plain', text: 'one\ntwo\nthree' });
		for (const link of [`${P}/a.ts:2`, `${P}/a.ts:2:5`, `${P}/a.ts#L3-L9`, `${P}/a.ts`]) c.openFile(link);
		await until(() => c.opened.peek() === 4);
		expect(c.items.peek().filter((i) => i.kind === 'file').map((i) => [i.name, i.line])).toEqual([['a.ts', 2], ['a.ts', 2], ['a.ts', 3], ['a.ts', undefined]]);
		expect(notices(c)).toEqual([]);
		expect(new Set(state.fileReads.map((r: any) => r.path))).toEqual(new Set([`${P}/a.ts`]));
		c.openFile('src/capture.js:9');
		await until(() => c.opened.peek() === 5);
		expect((state.fileReads.at(-1) as any).path).toBe('src/capture.js');
	});

	test('before 0.9 the same file is sent (no such refusal on that device)', async () => {
		const { c, state } = await ready({ version: '0.8.0' });
		state.files.set(`${P}/.env`, { mime: 'text/plain', text: 'TOKEN=x' });
		c.openFile(`${P}/.env`);
		await until(() => c.items.peek().some((i) => i.kind === 'file'));
	});

	test('the fake device refuses what 0.9.0 refuses (channel.rs test list)', () => {
		for (const p of ['.env', 'app/.env.local', 'prod.env', '.ssh/config', 'home/.ssh/known_hosts', 'id_rsa', 'keys/id_ed25519.pub', 'certs/server.pem', 'tls/site.KEY', 'store.p12', '.aws/credentials', 'credentials', 'repo/.git/config', 'secrets.json', '.netrc', 'vault.kdbx', 'auth.json']) expect(holdsSecrets(p)).toBe(true);
		for (const p of ['README.md', '.env.example', 'config/.env.sample', 'src/environment.ts', 'report.pdf', 'keyboard.png', 'notes/keys.md', 'monkey.json', '.github/workflows/ci.yml', '.gitignore', 'photos/id_card.jpg']) expect(holdsSecrets(p)).toBe(false);
	});
});

describe('a file too big to read whole', () => {
	test('0.9: read in 1 MiB parts after one size request; progress; assembled into one Blob, downloaded, byte for byte', async () => {
		const { c, state, env } = await ready();
		const data = bytes(3 * PART + 12345);
		state.files.set(`${P}/data.bin`, { mime: 'application/octet-stream', bytes: data });
		const seen: number[] = [];
		const stop = effect(() => {
			c.items.get();
			const t = transfer(c);
			if (t && seen.at(-1) !== t.read) seen.push(t.read);
		});
		c.openFile(`${P}/data.bin`);
		await until(() => transfer(c)?.state === 'done', 'read', 5000);
		stop();
		expect(seen).toEqual([0, PART, 2 * PART, 3 * PART, data.length]); // the card's progress, part by part
		expect(state.fileReads.map((r) => [r.preview ?? null, r.offset ?? null, r.length ?? null])).toEqual([
			[true, null, null],
			[null, 0, 0],
			[null, 0, PART],
			[null, PART, PART],
			[null, 2 * PART, PART],
			[null, 3 * PART, PART],
		]);
		expect(transfer(c)).toMatchObject({ name: 'data.bin', size: data.length, read: data.length, state: 'done' });
		expect(transfer(c)!.url).toBeUndefined();
		expect(env.downloads).toEqual(['data.bin']);
		const blob = env.downloaded[0] as Blob;
		expect(blob).toBeInstanceOf(Blob);
		expect(new Uint8Array(await blob.arrayBuffer())).toEqual(data);
	});

	test('audio and video play from a blob: URL in the thread (small ones too)', async () => {
		const { c, state, env } = await ready();
		state.files.set(`${P}/talk.mp4`, { mime: 'video/mp4', bytes: bytes(2 * PART + 7) });
		state.files.set(`${P}/hi.wav`, { mime: 'audio/wav', bytes: bytes(1000) });
		c.openFile(`${P}/talk.mp4`);
		await until(() => transfer(c)?.state === 'done', 'read', 5000);
		const t = transfer(c)!;
		expect(t.url).toMatch(/^blob:/);
		expect(new Uint8Array(await (await fetch(t.url!)).arrayBuffer()).length).toBe(2 * PART + 7);
		c.openFile(`${P}/hi.wav`);
		await until(() => c.items.peek().filter((i) => i.kind === 'transfer').length === 2);
		expect(c.items.peek().at(-1)).toMatchObject({ kind: 'transfer', mime: 'audio/wav', size: 1000, state: 'done' });
		expect(env.downloads).toEqual([]);
	});

	test('Cancel stops at once: no further part is asked, nothing downloaded', async () => {
		const { c, state, env, world } = await ready();
		state.files.set(`${P}/big.bin`, { mime: 'application/octet-stream', bytes: bytes(6 * PART) });
		const read = world.handlers['_webacp/file/read']!;
		world.handlers['_webacp/file/read'] = async (p, conn, m) => (p?.length === PART && (await Bun.sleep(30)), read(p, conn, m));
		c.openFile(`${P}/big.bin`);
		await until(() => (transfer(c)?.read ?? 0) >= PART, 'one part read');
		c.cancelTransfer(transfer(c)!.id);
		expect(transfer(c)!.state).toBe('cancelled');
		await Bun.sleep(150);
		// The part already asked for comes back and is dropped; no later one is asked.
		expect(state.fileReads.filter((r) => r.length === PART).map((r) => r.offset)).toEqual([0, PART]);
		expect(transfer(c)).toMatchObject({ state: 'cancelled', read: PART });
		expect(env.downloads).toEqual([]);
	});

	test(`over ${MAX_ASSEMBLED / 2 ** 20} MiB: not read, the card says why`, async () => {
		const { c, state, world } = await ready();
		state.files.set(`${P}/huge.mov`, { mime: 'video/quicktime', bytes: bytes(10) });
		const read = world.handlers['_webacp/file/read']!;
		world.handlers['_webacp/file/read'] = (p, conn, m) => {
			if (p?.preview) throw { code: -32602, message: `${P}/huge.mov is 300 MB; up to 2 MB here` };
			return { ...(read(p, conn, m) as object), size: MAX_ASSEMBLED + 1 };
		};
		c.openFile(`${P}/huge.mov`);
		await until(() => !!transfer(c));
		expect(transfer(c)).toMatchObject({ state: 'large', read: 0, size: MAX_ASSEMBLED + 1 });
		expect(state.fileReads.map((r) => r.length)).toEqual([0]); // (the whole read was refused above, unlogged)
	});

	test('a file that changes while it is read: stopped, said so', async () => {
		const { c, state, world } = await ready();
		state.files.set(`${P}/log.txt`, { mime: 'text/plain', bytes: bytes(3 * PART) });
		const read = world.handlers['_webacp/file/read']!;
		world.handlers['_webacp/file/read'] = (p, conn, m) => {
			const r = read(p, conn, m) as Record<string, unknown>;
			return p?.offset === PART ? { ...r, modified: 1 } : r;
		};
		c.openFile(`${P}/log.txt`);
		await until(() => transfer(c)?.state === 'failed');
		expect(transfer(c)).toMatchObject({ read: PART, error: 'log.txt changed while it was being read. Open it again.' });
	});

	test('before 0.9 (no parts): the device refuses it as before, in clear words; no part is asked', async () => {
		const { c, state } = await ready({ version: '0.8.0' });
		state.files.set(`${P}/big.bin`, { mime: 'application/octet-stream', bytes: bytes(3 * PART) });
		c.openFile(`${P}/big.bin`);
		await until(() => notices(c).length === 1);
		expect(notices(c)[0]!.text).toBe('big.bin is 3 MB; the webacp on your computer opens files up to 2 MB here. Update it to 0.9 or later to open bigger files.');
		expect(state.fileReads).toHaveLength(1);
		expect(transfer(c)).toBeUndefined();
	});
});
