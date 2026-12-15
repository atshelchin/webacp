// The headless client (headless/client.ts) against the fake relay over real WebSockets (Bun's own
// client, which sends no Origin) and the fake device with program keys: a page signed in as the
// owner makes the key, then a program connects with it and does what the page can — read the
// page's conversations, start one, stream a prompt, answer a permission, the app's files,
// reconnect after a drop — and is let go when the key is revoked or expires.
import { afterEach, describe, expect, test } from 'bun:test';
import { PAGE_CONVERSATION_NOTE, ProgramClient, ProgramError } from '../headless/client.ts';
import { SECRET_PREFIX, encodeSecret, readSecret } from '../src/program-secret.ts';
import { unb64url } from '../../clients/ts/base64url.ts';
import { connectUrl } from '../../clients/ts/pairing.ts';
import { keyOfSeed } from '../src/program-secret.ts';
import { ownerPage, ready, until, world } from './program-kit.ts';

let stops: (() => void)[] = [];
afterEach(() => {
	for (const stop of stops.splice(0).reverse()) stop();
});

/** A served world, a signed-in page, a key made by it. */
async function made(o: { days?: 30 | 90 | 365 } = {}) {
	const { world: w, state } = await world({ server: true });
	stops.push(() => w.server.stop(true));
	const a = await ownerPage(w);
	stops.push(() => a.hub.stop());
	w.own(a.address);
	const keys = await ready(a);
	const secret = await keys.create('test program', o.days ?? 30);
	return { w, state, a, keys, secret };
}

async function connect(secret: string, o: Partial<Parameters<typeof ProgramClient.connect>[0]> = {}) {
	const client = await ProgramClient.connect({ key: secret, offlineWait: 2000, reconnect: { tries: 5, backoff: () => 30 }, ...o });
	stops.push(() => client.close());
	return client;
}

describe('connecting', () => {
	test('a program connects without Origin, encrypted, as the app of the key: same folder, same conversations', async () => {
		const { w, a, secret } = await made();
		await a.c().send('hello from the page');
		const client = await connect(secret);
		const conn = w.conns.find((c) => c.program)!;
		expect(conn.origin).toBeNull();
		expect(conn.e2e).not.toBeNull();
		expect(conn.account).toBeNull();
		expect(conn.app).toBe(w.pageOrigin);
		expect(conn.frames.every((f) => f.includes('_webacp/e2e'))).toBe(true); // nothing in plaintext but the handshake
		const info = await client.info();
		expect(info.programKeys).toBe(true);
		expect(info.program).toMatchObject({ origin: w.pageOrigin, name: 'test program' });
		expect(info.workspace).toBe(w.chat!.workspace);
		const list = await client.conversations();
		expect(list.map((c) => c.title)).toContain('hello from the page');
		expect(w.programKeyOf(w.device.id, (await readSecret(secret)).key)!.firstUsed).toBeGreaterThan(0);
	});

	test('the relay refuses the key with an Origin header (a browser could not use it)', async () => {
		const { secret } = await made();
		const error = await connect(secret, { socket: (url) => new WebSocket(url, { headers: { Origin: 'http://localhost:4100' } } as any) as any }).catch((e) => e);
		expect(error).toBeInstanceOf(ProgramError);
		expect(error.code).toBe('revoked');
		expect(error.wire).toBe(4003);
	});

	test('a plain (unencrypted) request on a program channel is refused (-32004)', async () => {
		const { w, secret } = await made();
		const s = await readSecret(secret);
		const { privateKey } = await keyOfSeed(s.seed);
		// The shared client cannot even open a connection in the clear: a raw socket does, as a program of its own might.
		const ws = new WebSocket(await connectUrl({ relay: s.relay, keys: { privateKey } as CryptoKeyPair, key: s.key }, s.device));
		stops.push(() => ws.close());
		const heard: any[] = [];
		ws.onmessage = (event) => void heard.push(JSON.parse(String(event.data)));
		await until(() => heard.some((m) => m.method === '_webacp/status' && m.params?.device === 'online'), 'online');
		ws.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method: '_webacp/info', params: {} }));
		await until(() => heard.some((m) => m.id === 1), 'an answer');
		expect(heard.find((m) => m.id === 1).error.code).toBe(-32004);
		expect(w.conns.some((c) => c.program)).toBe(false);
	});

	test('a malformed or altered key never reaches the network; an expired one says so', async () => {
		const { w, secret } = await made();
		const before = w.verified;
		const altered = `${secret.slice(0, -4)}AAAA`;
		expect(((await ProgramClient.connect({ key: altered }).catch((e) => e)) as ProgramError).code).toBe('key');
		const s = await readSecret(secret);
		const expired = encodeSecret({ ...s, expires: Date.now() - 1000 });
		const e = (await ProgramClient.connect({ key: expired }).catch((x) => x)) as ProgramError;
		expect(e.code).toBe('expired');
		expect(e.message).not.toContain(s.seed);
		expect(w.verified).toBe(before);
	});

	test('the computer let the key expire: refused at the handshake (expired)', async () => {
		const { w, secret } = await made();
		const s = await readSecret(secret);
		w.programKeyOf(w.device.id, s.key)!.expires = Date.now() - 1;
		const error = (await connect(secret).catch((e) => e)) as ProgramError;
		expect(error.code).toBe('expired');
	});

	test('the computer is offline: offline', async () => {
		const { w, secret } = await made();
		w.setOnline(false);
		const error = (await connect(secret, { offlineWait: 200 }).catch((e) => e)) as ProgramError;
		expect(error.code).toBe('offline');
	});
});

describe('what a program does', () => {
	test("reads a conversation the page made, blocks as blocks; continuing it puts one sentence of context in front of the first prompt", async () => {
		const { state, a, secret } = await made();
		const doc = { version: 1, id: 'plan', title: 'Weekly plan', revision: 1, state: {}, root: { id: 'r', type: 'text', text: { text: 'Mon: run' } } };
		await a.c().send(`!say Here is your plan.\n!tool ui_render ${JSON.stringify({ document: doc })}`);
		const id = a.c().sessionId.peek();
		const client = await connect(secret);
		const turns = await client.read(id);
		expect(turns[0]).toMatchObject({ role: 'person' });
		const agent = turns.find((t) => t.role === 'agent') as any;
		expect(agent.items.map((i: any) => i.kind)).toEqual(['text', 'block']);
		expect(agent.items[1]).toMatchObject({ kind: 'block', id: 'plan', title: 'Weekly plan', document: { id: 'plan' } });
		const registered = state.registered.length;
		const session = await client.start({ conversation: id });
		expect(session.id).toBe(id);
		expect(session.pageMade).toBe(true);
		const { text, stopReason } = await session.send('and Tuesday?');
		expect(stopReason).toBe('end_turn');
		expect(text).toBe('You said: and Tuesday?');
		const sent = state.prompts.at(-1)!.prompt;
		expect(sent[0]).toMatchObject({ type: 'text', text: PAGE_CONVERSATION_NOTE, _meta: { webacp: { context: true } } });
		expect(sent[1]).toMatchObject({ text: 'and Tuesday?' });
		expect(state.registered.length).toBe(registered); // a program registers no GenUI tools
		// Only the first prompt carries it.
		await session.send('and Wednesday?');
		expect(state.prompts.at(-1)!.prompt).toEqual([{ type: 'text', text: 'and Wednesday?' }]);
	});

	test('a new conversation in the app folder: the computer gives the agent the app\'s rules; the page sees the same conversation', async () => {
		const { state, a, secret } = await made();
		const client = await connect(secret);
		const agents = await client.agents();
		expect(agents.filter((x) => x.available).map((x) => x.id)).toEqual(['claude', 'codex']);
		const session = await client.start();
		expect(session.cwd).toBe(state.workspace!);
		const turn = session.prompt('!say one two three');
		const updates: string[] = [];
		for await (const u of turn) if (u.sessionUpdate === 'agent_message_chunk') updates.push(u.content.text);
		expect(updates.join('')).toBe('one two three');
		expect(await turn.done).toBe('end_turn');
		const seen = state.seen.at(-1)!.prompt;
		expect(seen[0].text).toContain('<webacp-context>');
		expect(seen[0].text).toContain('DOMAIN RULES'); // the same persona as the page's sessions in the app folder
		expect(JSON.stringify(state.prompts.at(-1)!.prompt)).not.toContain('genui-guide');
		// The page lists it and reads it.
		await a.hub.loadRecorded(a.c());
		await until(() => a.hub.history.peek().some((h) => h.sessionId === session.id), 'the page lists the program conversation');
		await a.hub.openHistory(session.id);
		await until(() => a.c().thread.list.some((i: any) => i.kind === 'agent' && i.text === 'one two three'), 'the page shows it');
	});

	test('permission requests: denied by default, and said; a callback can allow once (never always)', async () => {
		const { state, secret } = await made();
		const events: any[] = [];
		const client = await connect(secret);
		client.on((e) => e.type === 'permission' && events.push(e));
		const session = await client.start();
		await session.send('!permission edit');
		expect(state.permissionAnswers.at(-1)).toEqual({ outcome: { outcome: 'selected', optionId: 'no' } });
		expect(events).toEqual([expect.objectContaining({ decision: 'deny', request: expect.objectContaining({ title: 'Write notes.md', kind: 'edit' }) })]);
		client.close();
		const allowing = await connect(secret, { onPermission: (r) => (r.kind === 'edit' ? 'allow' : 'deny') });
		await (await allowing.start()).send('!permission edit');
		expect(state.permissionAnswers.at(-1)).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
	});

	test("the app's files: list, write, read", async () => {
		const { state, secret } = await made();
		const client = await connect(secret);
		const written = await client.writeFile('notes/today.md', '# Today\n');
		expect(written).toEqual({ path: 'notes/today.md', bytes: 8 });
		expect(state.written).toContainEqual({ path: 'notes/today.md', content: '# Today\n' });
		const listed = await client.files();
		expect(listed.entries.map((e) => e.name)).toContain('today.md');
		state.files.set(`${state.workspace}/notes/today.md`, { mime: 'text/markdown', text: '# Today\n' });
		const read = await client.readFile('notes/today.md');
		expect(read).toMatchObject({ name: 'today.md', mime: 'text/markdown', text: '# Today\n' });
		state.files.set(`${state.workspace}/pic.png`, { mime: 'image/png', base64: 'iVBORw0KGgo=' });
		expect(Array.from((await client.readFile('pic.png')).bytes!.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
	});

	test('a program channel cannot make keys, manage the computer, or revoke another key; it can revoke its own', async () => {
		const { w, keys, secret } = await made();
		const other = await readSecret(await keys.create('another', 30));
		const client = await connect(secret);
		const account = await client.request('_webacp/account');
		expect(account.grants.map((g: any) => g.kind)).toContain('program');
		expect(((await client.request('_webacp/account/keys/add', { name: 'x', grant: { message: 'm', signature: '0x' } }).catch((e) => e)) as ProgramError).message).toContain('A program cannot make program keys');
		expect(((await client.request('_webacp/manage').catch((e) => e)) as ProgramError).wire).toBe(-32001);
		expect(((await client.request('_webacp/account/revoke', { key: other.key }).catch((e) => e)) as ProgramError).message).toContain('only its own key');
		const closed = new Promise<any>((r) => client.on((e) => e.type === 'status' && e.state === 'closed' && r(e)));
		await client.revokeSelf();
		expect((await closed).error.code).toBe('revoked');
		const s = await readSecret(secret);
		await until(() => !w.pairs.has(`${s.key}|${w.device.id}`), 'gone at the relay');
		expect(((await connect(secret).catch((e) => e)) as ProgramError).code).toBe('revoked');
	});
});

describe('staying connected', () => {
	test('a dropped connection comes back and takes its agent back (resume); a turn in flight finishes', async () => {
		const { w, state, secret } = await made();
		const client = await connect(secret);
		const session = await client.start();
		await session.send('first');
		const turn = session.prompt('!wait 300\n!say after the drop');
		await until(() => state.prompts.length >= 2, 'the turn started');
		w.conns.find((c) => c.program && !c.gone)!.ws.terminate();
		expect(await turn.done).toBe('end_turn');
		expect(state.resumes.length).toBe(1);
		const again = await session.send('second');
		expect(again.text).toBe('You said: second');
		expect(session.id).toBe(state.prompts.at(-1)!.sessionId);
	});

	test('revoked by the page while connected: let go at once (revoked); the turn fails, reconnecting is refused', async () => {
		const { keys, secret } = await made();
		const client = await connect(secret);
		const session = await client.start();
		const turn = session.prompt('!wait 400\n!say too late');
		await Bun.sleep(50);
		await keys.revoke((await readSecret(secret)).key);
		const error = (await turn.done.catch((e) => e)) as ProgramError;
		expect(error.code).toBe('revoked');
		expect(((await client.info().catch((e) => e)) as ProgramError).code).toBe('revoked');
	});

	test('the computer signs out (webacp logout): the program is let go; its key is gone at the relay', async () => {
		const { w, secret } = await made();
		const client = await connect(secret);
		const closed = new Promise<any>((r) => client.on((e) => e.type === 'status' && e.state === 'closed' && r(e)));
		await w.logout();
		expect((await closed).error.code).toBe('revoked');
		expect(w.pairs.has(`${(await readSecret(secret)).key}|${w.device.id}`)).toBe(false);
	});
});

test('the secret string carries what the contract says, and the seed is the key', async () => {
	const { w, secret } = await made();
	const json = JSON.parse(new TextDecoder().decode(unb64url(secret.slice(SECRET_PREFIX.length))));
	expect(Object.keys(json)).toEqual(['relay', 'device', 'devicePub', 'seed', 'key', 'origin', 'name', 'expires']);
	expect(json.relay).toBe(w.relay);
	expect((await keyOfSeed(json.seed)).key).toBe(json.key);
});
