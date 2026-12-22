// A fake WebACP relay + device (+ optionally a scripted agent) on Bun.serve, for
// tests/webacp.test.ts, tests/e2e.ts and `bun scripts/dev.ts --fake-agent`. The relay
// serves the pairing routes (with permissive CORS, noting the page's Origin) and
// a WebSocket that checks the connect signature, the clock, the pairing and the
// Origin; then it plays the device, optionally end to end encrypted. No real
// relay, device or agent is involved.
import { verifyMessage } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { b64url, unb64url } from '../../clients/ts/base64url.ts';
import { checkCode, commitment, deviceIdOf } from '../../clients/ts/keys.ts';
import { memoryBackend, type KvBackend } from '../src/storage.ts';
import { join } from 'node:path';
import { newPairing, type Pairing } from '../../clients/ts/pairing.ts';

const enc = new TextEncoder();
const dec = new TextDecoder();
const AAD = enc.encode('webacp/e2e/v1');
export const DEFER = Symbol('defer');

export async function until(check: () => unknown, ms = 3000) {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error(`timed out waiting for ${check.toString()}`);
		await Bun.sleep(5);
	}
}

// ---- The device's side of e2e (spec §2.5) -----------------------------------------

const nonce = (n: number) => {
	const iv = new Uint8Array(12);
	new DataView(iv.buffer).setBigUint64(4, BigInt(n));
	return iv;
};

export class DeviceE2e {
	sendN = 0;
	recvN = 0;
	constructor(
		private send: CryptoKey,
		private recv: CryptoKey,
	) {}
	async seal(text: string, n = this.sendN++) {
		const c = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce(n), additionalData: AAD }, this.send, enc.encode(text));
		return JSON.stringify({ jsonrpc: '2.0', method: '_webacp/e2e', params: { n, c: b64url(c) } });
	}
	async open(params: { n: number; c: string }) {
		if (params.n !== this.recvN) throw new Error('out of order');
		const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce(params.n), additionalData: AAD }, this.recv, unb64url(params.c));
		this.recvN++;
		return dec.decode(plain);
	}
}

async function acceptOffer(device: Identity, pageKey: string, offer: { pub: string; sig: string }) {
	const pageVerify = await crypto.subtle.importKey('raw', unb64url(pageKey), { name: 'Ed25519' }, false, ['verify']);
	const ok = await crypto.subtle.verify('Ed25519', pageVerify, unb64url(offer.sig), enc.encode(`webacp/e2e-offer/v1\n${device.id}\n${offer.pub}`));
	if (!ok) throw new Error('bad offer signature');
	const mine = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
	const pub = b64url(await crypto.subtle.exportKey('raw', mine.publicKey));
	const pagePub = await crypto.subtle.importKey('raw', unb64url(offer.pub), { name: 'X25519' }, false, []);
	const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: pagePub }, mine.privateKey, 256);
	const hkdf = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
	const salt = new Uint8Array(64);
	salt.set(unb64url(offer.pub), 0);
	salt.set(unb64url(pub), 32);
	const key = (info: string, usage: KeyUsage) =>
		crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode(info) }, hkdf, { name: 'AES-GCM', length: 256 }, false, [usage]);
	const session = new DeviceE2e(await key('webacp/e2e/v1 device>page', 'encrypt'), await key('webacp/e2e/v1 page>device', 'decrypt'));
	const sig = b64url(await crypto.subtle.sign('Ed25519', device.keys.privateKey, enc.encode(`webacp/e2e-accept/v1\n${device.id}\n${offer.pub}\n${pub}`)));
	return { session, params: { pub, sig } };
}

// ---- Fake relay + device ------------------------------------------------------------

export interface Identity {
	keys: CryptoKeyPair;
	pub: string;
	id: string;
}

export async function identity(): Promise<Identity> {
	const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
	const pub = b64url(await crypto.subtle.exportKey('raw', keys.publicKey));
	return { keys, pub, id: await deviceIdOf(pub) };
}

export type Handler = (params: any, conn: Conn, message: any) => unknown;

export class Conn {
	received: any[] = []; // what the page sent, decrypted
	frames: string[] = []; // raw frames from the page, as the relay saw them
	e2e: DeviceE2e | null = null;
	run = false;
	/** The device this connection reached (in-process sockets; the first device otherwise). */
	deviceId = '';
	agent = '';
	sessionIds: string[] = [];
	/** Sessions whose next prompt the device prefixes with its <webacp-context> (not recorded): session → the text. */
	contextDue = new Map<string, string>();
	/** The instructions this connection registered with its tools (cut to 8000 code points, as the device does). */
	instructions: string | null = null;
	stopped = false;
	gone = false;
	/** Simulates a dropped connection (in-process sockets). */
	dropped: () => void = () => {};
	/** After a resume: the connection that took this one's agent (messages follow it). */
	movedTo: Conn | null = null;
	/** Messages for a page that is gone (the parked run's buffer, §3.7). */
	buffer: any[] = [];
	/** With the unreleased `terminals` patch: the run this page started or joined (stays set after it leaves: the agent goes on). */
	live: FakeRun | null = null;
	/** Is one of `live`'s terminals now. */
	attached = false;
	terminal = 0;
	label = '';
	/** The page tools this connection registered (null: none registered). */
	tools: any[] | null = null;
	/** Hears `_webacp/conversations/changed`. */
	watching = false;
	/** The page's Origin as the relay saw it (null in-process and for programs). */
	origin: string | null = null;
	/** Came in as the computer's owner (§2.8): the owner's address; `admitted` once the device checked the grant. */
	account: string | null = null;
	admitted: FakeGrant | null = null;
	/** A program channel (program keys, docs/programs.md): the owner's program key it came in with, once the device let it in. */
	program: FakeGrant | null = null;
	/** Ends this connection from the relay's or the device's side: `_webacp/closed`, then the close (§2.4). */
	kick: (code: number, reason: string) => void = () => {};
	/** The app this page belongs to (its folder on the device); a program channel is the app of its key's origin. */
	get app() {
		return this.program?.origin ?? this.origin ?? this.world.pageOrigin;
	}
	/** Sends to wherever the page is now: this connection, the one that resumed it, or the buffer. */
	emit(message: unknown) {
		if (this.live) return this.live.emit(message);
		this.world.recorderOf(this)?.agentSaid(message);
		let target: Conn = this;
		while (target.movedTo) target = target.movedTo;
		if (target.gone) {
			target.buffer.push(message);
			return Promise.resolve();
		}
		return target.send(message);
	}
	pending = new Map<string | number, (message: any) => void>();
	next = 0;
	chain: Promise<unknown> = Promise.resolve();
	sending: Promise<unknown> = Promise.resolve();
	constructor(
		public ws: any,
		public key: string,
		public world: World,
	) {}
	#out: Promise<unknown> = Promise.resolve();
	/** Into the socket after `world.latency` ms, in order (each frame waits for its own time, not for the others'). */
	#deliver(frame: string) {
		const ms = this.world.latency;
		if (!ms) return this.ws.send(frame);
		const at = Date.now() + ms;
		this.#out = this.#out.then(() => Bun.sleep(Math.max(0, at - Date.now()))).then(() => !this.gone && this.ws.send(frame));
	}
	plain(message: unknown) {
		this.#deliver(JSON.stringify(message));
	}
	send(message: unknown) {
		const text = JSON.stringify(message);
		const e2e = this.e2e;
		const sealed = e2e ? e2e.seal(text) : Promise.resolve(text); // numbered now, sent in that order
		this.sending = this.sending.then(() => sealed).then((frame) => this.#deliver(frame));
		return this.sending;
	}
	notify(method: string, params: unknown) {
		return this.send({ jsonrpc: '2.0', method, params });
	}
	respond(id: unknown, result: unknown) {
		return this.send({ jsonrpc: '2.0', id, result });
	}
	request(method: string, params: unknown, id?: string | number): Promise<any> & { id?: string | number; cancel?: () => void } {
		if (this.live) return this.live.request(this, method, params, id);
		id ??= method === '_webacp/tools/call' ? `webacp:${++this.next}` : 1000 + ++this.next;
		return new Promise<any>((resolve) => {
			this.pending.set(id, resolve);
			// Through emit: while the page is away the request waits in the parked buffer.
			void this.emit({ jsonrpc: '2.0', id, method, params });
		});
	}
	/** The device answered the agent's request itself (5 minutes, §3.5): the page closes its card. */
	expire(id: string | number) {
		if (this.live) return this.live.expire(id);
		return this.notify('_webacp/permission_expired', { id });
	}
	sent(method: string) {
		return this.received.filter((m) => m.method === method);
	}
	async onFrame(text: string) {
		this.frames.push(text);
		let message = JSON.parse(text);
		if (message.method === '_webacp/e2e/offer') {
			// `world.device` first: a test may swap in an impostor under the device's id.
			const device = (this.world.device.id === this.deviceId || !this.deviceId ? this.world.device : this.world.devices.find((d) => d.id === this.deviceId)) ?? this.world.device;
			const program = this.world.programKeyOf(this.deviceId || this.world.device.id, this.key);
			if (!program && !this.account && this.world.options.programKeys && this.world.deviceRevoked.get(this.deviceId || this.world.device.id)?.keys.has(this.key)) {
				// A revoked key the relay may still let through (its registration goes a moment later): the device remembers it.
				this.plain({ jsonrpc: '2.0', method: '_webacp/e2e/refused', params: { reason: 'This program key was revoked' } });
				setTimeout(() => this.kick(4004, 'This program key was revoked'), 5);
				return;
			}
			if (program && !this.account) {
				// A program key: the device holds its grant already (no `grant` in the offer); a dead key is refused and let go.
				const refused = this.world.programRefusal(this.deviceId || this.world.device.id, program);
				if (refused) {
					this.plain({ jsonrpc: '2.0', method: '_webacp/e2e/refused', params: { reason: refused } });
					setTimeout(() => this.kick(4004, refused), 5);
					return;
				}
				const now = Date.now();
				program.firstUsed ||= now;
				program.lastUsed = now;
				this.program = program;
			} else if (this.account) {
				// The owner's permission for this key, checked before any key is agreed (§2.8, §14.3).
				const refused = await this.world.admitGrant(this, message.params ?? {});
				if (refused) {
					this.plain({ jsonrpc: '2.0', method: '_webacp/e2e/refused', params: { reason: refused } });
					return;
				}
			}
			const { session, params } = await acceptOffer(device, this.key, message.params);
			this.e2e = null;
			this.plain({ jsonrpc: '2.0', method: '_webacp/e2e/accept', params });
			this.e2e = session;
			return;
		}
		if (this.account && !this.admitted) {
			// Nothing reaches the device from an owner's page before the permission (§2.8).
			if (message.id !== undefined) this.plain({ jsonrpc: '2.0', id: message.id, error: { code: -32005, message: 'Show the owner\'s permission first: `_webacp/e2e/offer` with `grant`' } });
			return;
		}
		if (!this.e2e && !this.account && this.world.programKeyOf(this.deviceId || this.world.device.id, this.key)) {
			// A program channel is always end to end encrypted.
			if (message.id !== undefined) this.plain({ jsonrpc: '2.0', id: message.id, error: { code: -32004, message: 'A program key works only over an end-to-end encrypted channel' } });
			return;
		}
		if (!this.e2e && !this.world.options.plaintext) {
			// Every device takes only encrypted pages (webacp §2.5), unless its owner allows others for development.
			if (message.id !== undefined) this.plain({ jsonrpc: '2.0', id: message.id, error: { code: -32004, message: 'This computer takes only end-to-end encrypted pages: send `_webacp/e2e/offer` first' } });
			return;
		}
		if (this.e2e) {
			if (message.method !== '_webacp/e2e') throw new Error(`plaintext on an encrypted channel: ${text}`);
			message = JSON.parse(await this.e2e.open(message.params));
		}
		this.received.push(message);
		if (message.method === undefined && this.live && !this.pending.has(message.id)) {
			// The first answer to the agent's request counts; the others are told (§3.13).
			this.live.answer(this, message);
			return;
		}
		if (message.method === undefined) {
			// An answer to a request of this connection, or of one whose run moved here (a resume).
			const owner = this.pending.has(message.id) ? this : this.world.conns.find((c) => c.pending.has(message.id) && c.movedTo && this.#follows(c));
			owner?.pending.get(message.id)?.(message);
			owner?.pending.delete(message.id);
			return;
		}
		if (message.id === undefined) {
			if (message.method === 'session/cancel' && this.live) {
				// Any page may cancel; one naming a turn that is over cancels nothing (§3.13).
				const target = this.live.cancel(message);
				if (target) this.world.notified?.(message, target);
				return;
			}
			this.world.notified?.(message, this);
			return;
		}
		void this.handle(message); // not awaited: handlers wait for answers from the page
	}
	#follows(c: Conn): boolean {
		for (let at: Conn | null = c.movedTo, i = 0; at && i < 100; at = at.movedTo, i++) if (at === this) return true;
		return false;
	}
	async handle(message: any) {
		if (this.program) {
			// Each request: the key is still alive (expired, revoked, owner changed or signed out: let go at once).
			const refused = this.world.programRefusal(this.deviceId || this.world.device.id, this.program);
			if (refused) {
				this.kick(4004, refused);
				return;
			}
			this.program.lastUsed = Date.now();
			// Never the computer's manage methods (§2.9), whatever the origin.
			if (typeof message.method === 'string' && message.method.startsWith('_webacp/manage')) {
				await this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'A program cannot manage this computer' } });
				return;
			}
		}
		// What the device does to a prompt before the agent (and its record) sees it: a 0.7+ device
		// turns a voice message into a note asking the agent to transcribe the saved file (§3.8).
		// (`received` keeps what the page sent.)
		if (message.method === 'session/prompt' && this.world.devicePrompt) message = this.world.devicePrompt(message, this);
		// With the unreleased `terminals` patch: one turn at a time, the queue on the device (recorded when it starts).
		if (message.method === 'session/prompt' && this.live?.ended === false && this.attached) return this.live.prompt(this, message);
		if (message.method === 'session/prompt' && this.live && !this.attached) {
			await this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32002, message: 'This page is no longer attached to the agent (`_webacp/attach` again)' } });
			return;
		}
		if (message.method === 'session/prompt') {
			this.world.recorderOf(this)?.pageSaid(message);
			message = this.world.toAgent(message, this);
		}
		const handler = this.world.handlers[message.method];
		try {
			if (!handler) throw { code: -32601, message: `${message.method} not found` };
			const result = await handler(message.params, this, message);
			if (result !== DEFER) await this.respond(message.id, result);
		} catch (error: any) {
			await this.send({ jsonrpc: '2.0', id: message.id, error: { code: error.code ?? -32603, message: error.message ?? String(error) } });
		}
	}
}

export interface WorldOptions {
	port?: number;
	hostname?: string;
	deviceName?: string;
	/** Approve every pairing request by itself after this many ms. */
	autoApprove?: number;
	/** The device takes pages in the clear (its owner set `allow_unencrypted_pages`, for development); by default,
	 * as every device, it answers them -32004. */
	plaintext?: boolean;
	/** An agent with a session is parked when its page goes away (§3.7). */
	park?: boolean;
	/** The unreleased `terminals` patch (`features: ["terminals"]`, §3.13, in no WebACP release): runs with several pages,
	 * the queue on the device, titles kept. Off: a released device (no features; those methods answer -32601).
	 * The device's version and speech are chatAgent's (`version`, default 0.9.0). */
	terminals?: boolean;
	/** A 0.4 relay with accounts (§2.8): `/v1/devices`, tokens on connect, revocation. Off: an older relay (404 without CORS,
	 * as the real one). With `terminals` off and `accounts` on: a 0.4.0 device, which has accounts but no `features`. */
	accounts?: boolean;
	/** Program keys (docs/programs.md; an unreleased device patch, needs `accounts`): `_webacp/info.programKeys`,
	 * `_webacp/account/keys/add`, program channels. Off (the default): a released 0.9.0 device, which has none. */
	programKeys?: boolean;
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-allow-headers': 'content-type, authorization' };
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';

export class World {
	server!: ReturnType<typeof Bun.serve>;
	relay = '';
	device!: Identity;
	/** `key|device` → the Origin the pairing was requested from (null: no Origin, a program). */
	pairs = new Map<string, string | null>();
	/** Pairing codes: what the page asked with (its commitment to a nonce, §2.2), its status, and once the
	 * check is done, the six digits the device shows (`deviceCode`). */
	codes = new Map<string, { key: string; name: string; invite?: string; origin: string | null; status: any; commit?: string; deviceNonce?: string; deviceCode?: string }>();
	conns: Conn[] = [];
	verified = 0;
	skewed = false;
	online = true;
	/** Added to every HTTP answer and every frame to the page (ms): a slow network. */
	latency = 0;
	sessions = 0;
	parked: any[] = [];
	devices: Identity[] = [];
	deviceNames = new Map<string, string>();
	offlineDevices = new Set<string>();
	runs = 0;
	/** Notifications from the page (session/cancel…). */
	notified?: (message: any, conn: Conn) => void;
	/** The device's own change to a `session/prompt` before the agent sees it (chatAgent: voice messages, §3.8): a new message. */
	devicePrompt?: (message: any, conn: Conn) => any;
	chat?: ChatAgentState;
	/** Each device's record of the app's conversations (when `recording`: the app has a folder). */
	recorders = new Map<string, FakeRecorder>();
	recording = false;
	recorderOf(conn: Conn): FakeRecorder | undefined {
		if (!this.recording) return undefined;
		const id = conn.deviceId || this.device.id;
		let r = this.recorders.get(id);
		if (!r) this.recorders.set(id, (r = this.newRecorder()));
		return r;
	}
	newRecorder() {
		const r = new FakeRecorder();
		r.marks = !!this.options.terminals;
		return r;
	}
	/** A prompt as the agent gets it, after the record took the page's: a session's first one with the
	 * device's `<webacp-context>` in front (run.rs `send_from_page`, §3.11); with the `terminals` patch,
	 * without the page's context marks (the record keeps them). */
	toAgent(message: any, conn: Conn) {
		if (!Array.isArray(message.params?.prompt)) return message;
		const id = message.params?.sessionId;
		const context = conn.contextDue.get(id);
		const marked = this.options.terminals && message.params.prompt.some(isContext);
		if (context === undefined && !marked) return message;
		conn.contextDue.delete(id);
		const prompt = marked ? message.params.prompt.map(unmark) : message.params.prompt;
		// What the page sent stays with it, for `ChatAgentState.prompts` (not serialized).
		return { ...message, params: { ...message.params, prompt: [...(context === undefined ? [] : [{ type: 'text', text: `<webacp-context>\n${context}\n</webacp-context>` }]), ...prompt], [PAGE_PROMPT]: message.params.prompt } };
	}
	/** The first device's record. */
	get recorder(): FakeRecorder | undefined {
		return this.recording ? this.recorderFor(this.device.id) : undefined;
	}
	constructor(public options: WorldOptions = {}) {}

	// ---- runs with several pages (the unreleased `terminals` patch), accounts (0.4+) --------------------------------------------------
	runs04: FakeRun[] = [];
	/** `_webacp/conversations/changed` comes this long after a change (the device: about 0.3 s). */
	changesEvery = 30;
	#changes = new Map<string, Set<string>>();
	#changesTimer: ReturnType<typeof setTimeout> | null = null;
	/** The app's origin for pages connected in-process (no Origin header there). */
	pageOrigin = 'http://localhost:4100';
	/** The sub3 the relay and the devices trust (the relay's SUB3, the device's `[account] sub3`). */
	sub3Issuer = 'https://sub3.test';
	sub3Chain = 5042;
	/** Set: a computer with no owner is past its own free week and pages paired with it are refused 4005 with this reason. */
	pairedWeekOver: string | null = null;
	/** Device id → its owner's address (lowercase), after `webacp login`. */
	owners = new Map<string, string>();
	/** The relay's account objects, by owner. */
	accountsData = new Map<string, FakeAccount>();
	/** Each device's grants.json and revoked.json. */
	deviceGrants = new Map<string, FakeGrant[]>();
	deviceRevoked = new Map<string, { keys: Set<string>; before: number }>();
	/** Requests the relay's account routes got (for tests: what reached the relay). */
	accountCalls: { path: string; owner?: string; body?: any }[] = [];

	/** A conversation of the app changed: watching pages hear it a moment later (§3.13). */
	changed(sessionId: string | undefined, what: 'prompt' | 'turn' | 'title') {
		if (!sessionId || !this.options.terminals) return;
		const set = this.#changes.get(sessionId) ?? new Set();
		set.add(what);
		this.#changes.set(sessionId, set);
		this.#changesTimer ??= setTimeout(() => {
			this.#changesTimer = null;
			const sessions = [...this.#changes].map(([sessionId, what]) => ({ sessionId, what: [...what] }));
			this.#changes.clear();
			for (const c of this.conns) if (c.watching && !c.gone) void c.notify('_webacp/conversations/changed', { sessions });
		}, this.changesEvery);
	}

	recorderFor(deviceId: string): FakeRecorder | undefined {
		if (!this.recording) return undefined;
		let r = this.recorders.get(deviceId);
		if (!r) this.recorders.set(deviceId, (r = this.newRecorder()));
		return r;
	}

	/** `webacp login` on a device: it belongs to `address` now (the relay notes it, the free week starts). */
	own(address: string, device: Identity = this.device, name?: string) {
		const owner = address.toLowerCase();
		this.owners.set(device.id, owner);
		const acct = this.accountOf(owner);
		acct.devices = [...acct.devices.filter((d) => d.id !== device.id), { id: device.id, pub: device.pub, name: name ?? this.deviceNames.get(device.id) ?? this.options.deviceName ?? 'test-mac', since: Date.now() }];
		return acct;
	}

	accountOf(owner: string): FakeAccount {
		let a = this.accountsData.get(owner);
		if (!a) this.accountsData.set(owner, (a = { first: Date.now(), trialEnds: Date.now() + 7 * 86_400_000, member: null, devices: [], revoked: new Set(), before: 0, upgrade: `${this.sub3Issuer}/checkout?product=webacp/relay&item=pro&user=${owner}` }));
		return a;
	}

	/** The device checks an owner's page's grant before agreeing on keys (§2.8): null when let in. */
	admitGrant(conn: Conn, params: any): Promise<string | null> {
		return checkGrant(this, conn, params);
	}

	// ---- program keys (docs/programs.md; the contract's §3–§5) ----------------------------------------
	/** What each computer showed its person ("{origin} made a key for programs: {name}"). */
	notices: string[] = [];
	/** The relay refuses (or cannot be reached for) a program key's registration. */
	relayRefusesPrograms = false;

	/** The program key `key` the device holds (any state), or undefined. */
	programKeyOf(deviceId: string, key: string): FakeGrant | undefined {
		if (!this.options.programKeys) return undefined;
		return (this.deviceGrants.get(deviceId) ?? []).find((g) => g.kind === 'program' && g.key === key);
	}

	/** Why a program key no longer lets a channel in (null: it does): expired, revoked, the owner changed or signed out. */
	programRefusal(deviceId: string, grant: FakeGrant): string | null {
		if (!(this.deviceGrants.get(deviceId) ?? []).includes(grant)) return 'This program key was revoked';
		if (this.deviceRevoked.get(deviceId)?.keys.has(grant.key)) return 'This program key was revoked';
		if (this.owners.get(deviceId) !== grant.owner) return "This computer's owner changed: the program key no longer counts";
		if (grant.issued < (this.deviceRevoked.get(deviceId)?.before ?? 0)) return 'This program key was revoked';
		if (grant.expires <= Date.now()) return 'This program key expired';
		return null;
	}

	/** The device registers a program key with the relay as a program pairing (contract §4): `POST /v1/pair`
	 * without Origin, with a name, then `POST /v1/pair/approve` signed by the device. */
	async registerProgram(deviceId: string, key: string, name: string): Promise<void> {
		if (this.relayRefusesPrograms) throw new Error('The relay could not be reached');
		const device = this.devices.find((d) => d.id === deviceId) ?? this.device;
		const paired = await this.route(new Request('http://relay.test/v1/pair', { method: 'POST', body: JSON.stringify({ key, name }) }));
		const code = ((await paired!.json()) as any).code as string;
		const ts = Date.now();
		const sig = b64url(await crypto.subtle.sign('Ed25519', device.keys.privateKey, enc.encode(`webacp/approve/v1\n${code}\n${device.id}\n${ts}`)));
		const approved = await this.route(new Request('http://relay.test/v1/pair/approve', { method: 'POST', body: JSON.stringify({ code, device: device.id, pub: device.pub, name: this.deviceNames.get(device.id) ?? this.options.deviceName ?? 'test-mac', ts, sig }) }));
		if (!approved?.ok) throw new Error('The relay refused the key');
	}

	/** The device removes a program key at the relay (its signed revocation, `POST /v1/revoke`). */
	async unregisterProgram(deviceId: string, key: string): Promise<void> {
		const device = this.devices.find((d) => d.id === deviceId) ?? this.device;
		const ts = Date.now();
		const sig = b64url(await crypto.subtle.sign('Ed25519', device.keys.privateKey, enc.encode(`webacp/revoke/v1\n${device.id}\n${key}\n${ts}`)));
		await this.route(new Request('http://relay.test/v1/revoke', { method: 'POST', body: JSON.stringify({ device: device.id, pub: device.pub, key, ts, sig }) }));
	}

	/** `webacp logout` on a device: no owner; its program keys go, at the relay too, and their channels close. */
	async logout(device: Identity = this.device) {
		this.owners.delete(device.id);
		const grants = this.deviceGrants.get(device.id) ?? [];
		const programs = grants.filter((g) => g.kind === 'program');
		this.deviceGrants.set(device.id, grants.filter((g) => g.kind !== 'program'));
		for (const c of this.conns) if (!c.gone && c.program && c.deviceId === device.id) c.kick(4004, 'This computer signed out');
		for (const g of programs) await this.unregisterProgram(device.id, g.key);
	}

	/** The relay's account status (account.rs `status`). */
	accountStatus(owner: string) {
		const a = this.accountOf(owner);
		const inTrial = Date.now() < a.trialEnds;
		// If sub3 cannot be asked (member null), nobody is shut out for it.
		return { first: a.first, trialEnds: a.trialEnds, member: a.member, memberEnds: a.member ? (a.memberEnds ?? null) : null, allowed: inTrial || a.member !== false, upgrade: a.upgrade };
	}

	/** A sub3 session token's claims, as the relay checks them (the fake does not check signatures). */
	tokenClaims(token: string | null): { owner: string; audience: string; issued: number } | null {
		if (!token) return null;
		try {
			const c = JSON.parse(new TextDecoder().decode(unb64url(token.split('.')[1] ?? '')));
			// As the relay's verify_token: iss exactly its SUB3, not expired, a lowercase address, a string aud, an iat.
			if (c.iss !== this.sub3Issuer || typeof c.exp !== 'number' || c.exp <= Date.now() / 1000 || typeof c.sub !== 'string' || !/^0x[0-9a-f]{40}$/.test(c.sub)) return null;
			if (typeof c.aud !== 'string' || typeof c.iat !== 'number') return null;
			return { owner: c.sub, audience: c.aud, issued: c.iat };
		} catch {
			return null;
		}
	}

	/** Who may connect (the relay's checks of §2.3 and §2.8, then the device's door): null when let in. */
	async admit(q: URLSearchParams, origin: string | null): Promise<{ refuse: [number, string] | null; account: string | null }> {
		const refused = await this.verify(q, origin, false, true);
		if (refused) return { refuse: refused, account: null };
		const [device, key] = [q.get('device') ?? '', q.get('key') ?? ''];
		const paired = this.pairs.has(`${key}|${device}`);
		let account: string | null = null;
		const token = this.options.accounts ? q.get('token') : null;
		let issued = 0;
		if (token) {
			const claims = this.tokenClaims(token);
			if (!claims) return { refuse: [4001, 'The sub3 sign-in is not valid or has expired: sign in again'], account: null };
			if ((origin ?? this.pageOrigin) !== claims.audience) return { refuse: [4001, 'The sub3 sign-in belongs to another website'], account: null };
			issued = claims.issued;
			if (!paired) {
				if (this.owners.get(device) !== claims.owner) return { refuse: [4003, this.owners.has(device) ? 'This computer belongs to another account' : 'This browser is not paired with the device'], account: null };
				account = claims.owner;
			}
		}
		if (!paired && !account) return { refuse: [4003, 'Not paired'], account: null };
		if (paired && this.pairs.get(`${key}|${device}`) !== origin) return { refuse: [4003, 'Not paired'], account: null };
		const owner = this.options.accounts ? this.owners.get(device) : undefined;
		if (owner) {
			const a = this.accountOf(owner);
			if (account && a.revoked.has(key)) return { refuse: [4003, "This browser's permission was revoked: sign in again"], account: null };
			if (account && issued * 1000 < a.before) return { refuse: [4003, 'Sign-ins before a revocation no longer count: sign in again'], account: null };
			const status = this.accountStatus(owner);
			if (!status.allowed) return { refuse: [4005, `upgrade_required: the free week has ended; become a member at ${status.upgrade}`], account: null };
		} else if (paired && this.pairedWeekOver) return { refuse: [4005, this.pairedWeekOver], account: null };
		this.verified++;
		return { refuse: null, account };
	}
	handlers: Record<string, Handler> = {
		'_webacp/info': (_p, conn) => ({
			device: this.device.id,
			name: this.options.deviceName ?? 'test-mac',
			version: '0.9.0',
			speech: { engine: null },
			agents: [
				{ id: 'codex', name: 'Codex', available: false },
				{ id: 'claude', name: 'Claude Code', available: true },
				{ id: 'goose', name: 'goose', available: true },
			],
			roots: ['/home/u/projects'],
			running: conn.run ? { run: 1, agent: 'claude', sessions: [] } : null,
			parked: this.parked,
			limits: { agents: 4, runningAgents: 0 },
			workspace: null,
		}),
		'_webacp/tools/register': (p) => ({ registered: p.tools.length }),
		'_webacp/workspace': () => ({ path: '/home/u/webacp-apps/genui.test', created: true }),
		initialize: (_p, conn) => {
			conn.run = true;
			return { protocolVersion: 1, agentInfo: { name: 'fake-agent' }, agentCapabilities: {} };
		},
		'session/new': () => ({ sessionId: `s${++this.sessions}` }),
		'session/prompt': () => ({ stopReason: 'end_turn' }),
		'_webacp/resume': (p, conn) => {
			const run = this.parked.find((r) => r.run === p.run);
			if (!run) throw { code: -32002, message: 'nothing to resume' };
			conn.run = true;
			return { run, initialize: {}, buffered: 0 };
		},
	};

	/** The person approves `code` on the device. With the pairing check (§2.2): the device answers with its key and
	 * a nonce, the page reveals its own, and the device approves (`/v1/pair/reveal` below). Without it (a page of
	 * 0.10.4): approved at once. */
	approve(code: string) {
		const entry = this.codes.get(code);
		if (!entry) return;
		const device = { device: this.device.id, devicePub: this.device.pub, deviceName: this.options.deviceName ?? 'test-mac' };
		if (!entry.commit) {
			entry.status = { status: 'approved', ...device };
			return;
		}
		entry.deviceNonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
		entry.status = { status: 'check', ...device, nonce: entry.deviceNonce, revealed: false };
	}

	/** The relay's HTTP routes (pairing). `upgrade` is Bun's WebSocket upgrade, absent in-process. */
	async route(req: Request, upgrade?: (data: { key: string; refuse: [number, string] | null; origin: string | null; account: string | null; device: string }) => boolean): Promise<Response | undefined> {
		const url = new URL(req.url);
		if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
		if (url.pathname === '/v1/pair' && req.method === 'POST') {
			const body: any = await req.json();
			const code = Array.from({ length: 8 }, () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join('').replace(/^(.{4})/, '$1-');
			const expires = Date.now() + 600_000;
			this.codes.set(code, { key: body.key, name: body.name, invite: body.invite, origin: req.headers.get('origin'), status: { status: 'pending', expires }, ...(typeof body.commit === 'string' ? { commit: body.commit } : {}) });
			if (this.options.autoApprove !== undefined) setTimeout(() => this.approve(code), this.options.autoApprove);
			return Response.json({ code, expires }, { headers: CORS });
		}
		if (url.pathname === '/v1/pair/reveal' && req.method === 'POST') {
			// The page's nonce: it must open the commitment; the device then shows the code and the person approves.
			const body: any = await req.json().catch(() => ({}));
			const entry = this.codes.get(String(body.code));
			if (!entry || entry.key !== body.key || entry.status === 'gone') return Response.json({ error: 'Unknown or expired pairing code' }, { status: 404, headers: CORS });
			if (entry.status.status !== 'check') return Response.json({ error: 'The computer has not answered yet' }, { status: 409, headers: CORS });
			if ((await commitment(entry.key, String(body.nonce))) !== entry.commit) return Response.json({ error: 'This nonce does not match the commitment' }, { status: 400, headers: CORS });
			const { device, devicePub, deviceName } = entry.status;
			entry.deviceCode = await checkCode(entry.origin ?? '', entry.key, devicePub, String(body.nonce), entry.deviceNonce!);
			entry.status = { status: 'approved', device, devicePub, deviceName };
			return Response.json({ ok: true }, { headers: CORS });
		}
		if (url.pathname === '/v1/pair/status') {
			const entry = this.codes.get(url.searchParams.get('code') ?? '');
			if (!entry || entry.key !== url.searchParams.get('key') || entry.status === 'gone') return new Response('', { status: 404, headers: CORS });
			if (entry.status.status === 'approved') this.pairs.set(`${entry.key}|${entry.status.device}`, entry.origin);
			return Response.json(entry.status, { headers: CORS });
		}
		if ((url.pathname === '/v1/pair/approve' || url.pathname === '/v1/revoke') && req.method === 'POST') {
			// The device's signed requests (webacp-relay pairing.rs / lib.rs): `webacp/approve/v1`, `webacp/revoke/v1`.
			const body: any = await req.json().catch(() => ({}));
			const approve = url.pathname === '/v1/pair/approve';
			const text = approve ? `webacp/approve/v1\n${body.code}\n${body.device}\n${body.ts}` : `webacp/revoke/v1\n${body.device}\n${body.key}\n${body.ts}`;
			let ok = false;
			try {
				const verify = await crypto.subtle.importKey('raw', unb64url(String(body.pub)), { name: 'Ed25519' }, false, ['verify']);
				ok = (await deviceIdOf(String(body.pub))) === body.device && Math.abs(Date.now() - Number(body.ts)) <= 300_000 && (await crypto.subtle.verify('Ed25519', verify, unb64url(String(body.sig)), enc.encode(text)));
			} catch {
				ok = false;
			}
			if (!ok) return Response.json({ error: 'Bad device signature' }, { status: 401 });
			if (approve) {
				const entry = this.codes.get(String(body.code));
				if (!entry || entry.status.status !== 'pending') return Response.json({ error: 'No such pairing code' }, { status: 404 });
				entry.status = { status: 'approved', device: body.device, devicePub: body.pub, deviceName: String(body.name ?? '') };
				this.pairs.set(`${entry.key}|${body.device}`, entry.origin);
				return Response.json({ approved: true });
			}
			this.pairs.delete(`${body.key}|${body.device}`);
			for (const c of this.conns) if (!c.gone && c.key === body.key && (c.deviceId || this.device.id) === body.device) c.kick(4003, 'The device revoked this pairing');
			return Response.json({ revoked: true });
		}
		if (url.pathname === '/v1/presence') {
			const refuse = await this.verify(url.searchParams, req.headers.get('origin'), false);
			if (refuse) return new Response('', { status: 403, headers: CORS });
			const device = url.searchParams.get('device') ?? '';
			return Response.json({ online: this.online && !this.offlineDevices.has(device) }, { headers: CORS });
		}
		if (url.pathname === '/v1/connect' && upgrade) {
			const key = url.searchParams.get('key') ?? '';
			const origin = req.headers.get('origin');
			const { refuse, account } = await this.admit(url.searchParams, origin);
			if (upgrade({ key, refuse, origin, account, device: url.searchParams.get('device') ?? '' })) return undefined;
		}
		if (this.options.accounts && (url.pathname === '/v1/devices' || url.pathname === '/v1/account/revoke')) {
			const token = /^Bearer (.+)$/.exec(req.headers.get('authorization') ?? '')?.[1] ?? null;
			const claims = this.tokenClaims(token);
			const origin = req.headers.get('origin') ?? this.pageOrigin;
			if (!claims || claims.audience !== origin) return Response.json({ error: !token ? 'Sign in with sub3 first' : claims ? 'The sub3 sign-in belongs to another website' : 'The sub3 sign-in is not valid or has expired' }, { status: 401, headers: CORS });
			if (url.pathname === '/v1/devices') {
				this.accountCalls.push({ path: url.pathname, owner: claims.owner });
				const a = this.accountOf(claims.owner);
				const devices = a.devices.map((d) => ({ ...d, online: this.online && !this.offlineDevices.has(d.id) }));
				return Response.json({ owner: claims.owner, devices, account: this.accountStatus(claims.owner) }, { headers: CORS });
			}
			const body: any = await req.json().catch(() => ({}));
			this.accountCalls.push({ path: url.pathname, owner: claims.owner, body });
			const a = this.accountOf(claims.owner);
			if (typeof body.key === 'string') a.revoked.add(body.key);
			else if (typeof body.before === 'number') a.before = Math.min(body.before, Date.now());
			else return Response.json({ error: 'Say which key to revoke, or before when' }, { status: 400, headers: CORS });
			// Disconnected everywhere at once (the relay's kick: they come back and are checked again).
			for (const c of this.conns) if (!c.gone && c.account === claims.owner && (body.key ? c.key === body.key : true)) c.kick(4003, "This browser's permission was revoked or its account changed");
			return Response.json({ revoked: true, devices: a.devices.length }, { headers: CORS });
		}
		// As the relay: `Response::error("Not found", 404)`, without CORS headers (a page sees a network error).
		return new Response('Not found', { status: 404 });
	}

	/** The connect / presence signature checks (§2.3, §2.7); null when accepted. */
	async verify(q: URLSearchParams, origin: string | null, count: boolean, signatureOnly = false): Promise<[number, string] | null> {
		const [device, key, ts, sig] = ['device', 'key', 'ts', 'sig'].map((k) => q.get(k) ?? '');
		const pair = `${key}|${device}`;
		try {
			const verify = await crypto.subtle.importKey('raw', unb64url(key), { name: 'Ed25519' }, false, ['verify']);
			const ok = await crypto.subtle.verify('Ed25519', verify, unb64url(sig), enc.encode(`webacp/connect/v1\n${device}\n${ts}`));
			if (!ok) return [4001, 'Bad signature'];
			if (this.skewed || Math.abs(Date.now() - Number(ts)) > 300_000) return [4002, 'Clock skew'];
			if (signatureOnly) return null;
			if (!this.pairs.has(pair) || this.pairs.get(pair) !== origin) return [4003, 'Not paired'];
			if (count) this.verified++;
			return null;
		} catch {
			return [4001, 'Malformed'];
		}
	}

	async start() {
		this.device = await identity();
		this.devices = [this.device];
		this.server = Bun.serve({
			port: this.options.port ?? 0,
			hostname: this.options.hostname ?? 'localhost',
			fetch: async (req, server) => {
				if (this.latency) await Bun.sleep(this.latency);
				return this.route(req, (data) => server.upgrade(req, { data }));
			},
			websocket: {
				open: (ws: any) => {
					const { key, refuse } = ws.data;
					if (refuse) {
						ws.send(JSON.stringify({ jsonrpc: '2.0', method: '_webacp/closed', params: { code: refuse[0], reason: refuse[1] } }));
						ws.close(refuse[0], refuse[1]);
						return;
					}
					const conn = new Conn(ws, key, this);
					ws.data.conn = conn;
					conn.deviceId = ws.data.device || this.device.id;
					conn.origin = ws.data.origin ?? null;
					conn.account = ws.data.account ?? null;
					conn.kick = (code, reason) => {
						if (conn.gone) return;
						ws.send(JSON.stringify({ jsonrpc: '2.0', method: '_webacp/closed', params: { code, reason } }));
						ws.close(code, reason);
						this.onPageGone(conn, code);
					};
					this.conns.push(conn);
					conn.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: this.online && !this.offlineDevices.has(conn.deviceId) ? 'online' : 'offline' } });
				},
				message: (ws: any, data) => {
					const conn: Conn = ws.data.conn;
					conn.chain = conn.chain.then(() => conn.onFrame(String(data))).catch((e) => console.error('fake device:', e));
				},
				close: (ws: any, code: number) => {
					const conn: Conn | undefined = ws.data.conn;
					if (conn) this.onPageGone(conn, code);
				},
			},
		});
		this.relay = `ws://${this.options.hostname ?? 'localhost'}:${this.server.port}`;
		return this;
	}

	/** The same relay and device without a server: pages connect through `socket` and `fetch` (no port). */
	async local() {
		this.device = await identity();
		this.devices = [this.device];
		this.relay = 'ws://localhost:1';
		this.server = { stop() {} } as unknown as ReturnType<typeof Bun.serve>;
		return this;
	}

	/** Another computer behind the same relay. */
	async addDevice(name: string) {
		const d = await identity();
		this.devices.push(d);
		this.deviceNames.set(d.id, name);
		return d;
	}

	/** In-process HTTP: the relay's pairing and presence routes. */
	fetch = async (input: string, init?: RequestInit): Promise<Response> => (await this.route(new Request(input, init))) ?? new Response('not found', { status: 404 });

	/** In-process WebSockets (a `WebSocketFactory`): the same checks as /v1/connect, then the device. */
	socket = (url: string) => {
		const page: any = { readyState: 0, onmessage: null, onclose: null };
		let conn: Conn | null = null;
		let closed = false;
		const deliver = (fn: () => void) => setTimeout(() => !closed && fn(), 0);
		const end = (code: number, reason: string) => {
			if (closed) return;
			closed = true;
			page.readyState = 3;
			setTimeout(() => page.onclose?.({ code, reason }), 0);
			if (conn) this.onPageGone(conn, code);
		};
		const ws = {
			send: (text: string) => deliver(() => page.onmessage?.({ data: text })),
			close: (code = 1000, reason = '') => end(code, reason),
		};
		page.send = (text: string) => {
			if (closed || !conn) return;
			const c = conn;
			c.chain = c.chain.then(() => c.onFrame(String(text))).catch((e) => console.error('fake device:', e));
		};
		page.close = (code = 1000) => {
			if (closed) return;
			closed = true;
			page.readyState = 3;
			if (conn) this.onPageGone(conn, code);
		};
		void (async () => {
			const q = new URL(url).searchParams;
			const { refuse, account } = await this.admit(q, null);
			if (closed) return;
			page.readyState = 1;
			if (refuse) {
				deliver(() => page.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', method: '_webacp/closed', params: { code: refuse[0], reason: refuse[1] } }) }));
				setTimeout(() => end(refuse[0], refuse[1].slice(0, 120)), 1);
				return;
			}
			conn = new Conn(ws, q.get('key') ?? '', this);
			conn.deviceId = q.get('device') ?? this.device.id;
			conn.account = account;
			conn.dropped = () => end(1006, '');
			const c = conn;
			conn.kick = (code, reason) => {
				if (closed) return;
				deliver(() => page.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', method: '_webacp/closed', params: { code, reason } }) }));
				setTimeout(() => end(code, reason), 1);
				c.gone = true;
			};
			this.conns.push(conn);
			conn.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: this.online && !this.offlineDevices.has(conn.deviceId) ? 'online' : 'offline' } });
		})();
		return page;
	};

	/** The page's connection ended: with `park`, an agent with a session waits 5 minutes for a resume (§3.7). */
	onPageGone(conn: Conn, _code: number) {
		if (conn.live) {
			conn.gone = true;
			if (conn.attached) conn.live.leave(conn, false);
			return;
		}
		conn.gone = true;
		if (this.options.park && conn.run && conn.sessionIds.length && !conn.stopped && !conn.movedTo) {
			// Parked runs are per page key: another page (browser) never sees or takes them.
			this.parked.push({ run: ++this.runs, agent: conn.agent, sessions: [...conn.sessionIds], seconds: 1, parkedSeconds: 0, conn, key: conn.key });
		}
	}

	get last() {
		return this.conns.at(-1)!;
	}

	/** The device goes offline / comes back: the relay tells every page connected to it. */
	setOnline(on: boolean) {
		this.online = on;
		for (const conn of this.conns) if (!conn.gone) conn.plain({ jsonrpc: '2.0', method: '_webacp/status', params: { device: on ? 'online' : 'offline' } });
	}

	/** A page key already paired with this device, kept in `storage`. */
	async paired(storage: KvBackend = memoryBackend(), devices: Identity[] = [this.device]): Promise<{ storage: KvBackend; pairing: Pairing }> {
		const pairing = await newPairing(this.relay);
		pairing.devices = devices.map((d) => ({ id: d.id, name: this.deviceNames.get(d.id) ?? 'test-mac', pub: d.pub }));
		pairing.current = devices[0]!.id;
		await storage.set('pairings', this.relay, pairing);
		for (const d of devices) this.pairs.set(`${pairing.key}|${d.id}`, null);
		return { storage, pairing };
	}
}

// ---- The device's conversation record (webacp-cli src/workspace/record.rs) -------------------
//
// As the device does it: the page's `session/prompt`s as sent (what the device puts in
// front for the agent, `<webacp-context>`, is not recorded), the agent's session
// updates with runs of message / thought chunks joined, the answer that ends each
// turn; what an agent replays on `session/load` is not recorded. The index entry's
// title is the first text block of the first prompt (prompt_title: whitespace runs
// joined, 80 characters and "…"); a session never written in has no file and is not
// listed.

export interface RecordedEntry {
	sessionId: string;
	agent: string;
	cwd?: string;
	title: string;
	/** Named by the person or the agent (`_webacp/conversations/rename`, the unreleased `terminals` patch). */
	titleBy?: 'person' | 'agent';
	started: number;
	updated: number;
	file: string;
	continues?: string;
}

/** A block the page marked as its own context (`_meta.webacp.context`, §3.4). */
const isContext = (b: any) => b?._meta?.webacp?.context === true;
/** The block without the mark (the patch strips it before the agent; other `_meta` stays). */
function unmark(b: any) {
	if (!isContext(b)) return b;
	const { context: _c, ...webacp } = b._meta.webacp;
	const { webacp: _w, ...meta } = b._meta;
	const rest = Object.keys(webacp).length ? { ...meta, webacp } : meta;
	const { _meta: _m, ...block } = b;
	return Object.keys(rest).length ? { ...block, _meta: rest } : block;
}

export function promptTitle(message: any, marks = false): string {
	const blocks = Array.isArray(message?.params?.prompt) ? message.params.prompt : [];
	// `marks`: the `terminals` patch never titles with a block the page marked as its context (`_meta.webacp.context`).
	const text = blocks.find((b: any) => b?.type === 'text' && typeof b.text === 'string' && !(marks && isContext(b)))?.text ?? '';
	const line = text.split(/\s+/).filter(Boolean).join(' ');
	const chars = Array.from(line);
	return chars.length > 80 ? `${chars.slice(0, 80).join('')}…` : line;
}

export class FakeRecorder {
	index: RecordedEntry[] = [];
	files = new Map<string, any[]>();
	/** Prompt request id → session. */
	prompts = new Map<string, string>();
	pending = new Map<string, { t: number; kind: string; text: string }>();
	/** Lines one `read` returns at most (the device: 1000). */
	pageSize = 1000;
	now: () => number = () => Date.now();
	/** Honours the context mark in titles (the `terminals` patch; released devices do not know it). */
	marks = false;
	constructor(public agentOf: (sessionId: string) => string = () => 'claude') {}

	/** session/new answered (or load: the entry exists). */
	begin(sessionId: string, agent: string, cwd?: string, continues?: string) {
		let e = this.index.find((x) => x.sessionId === sessionId);
		if (!e) this.index.push((e = { sessionId, agent, title: '', started: this.now(), updated: this.now(), file: `${sessionId}.jsonl` }));
		e.agent = agent;
		if (cwd) e.cwd = cwd;
		if (continues && continues !== sessionId && this.index.some((x) => x.sessionId === continues)) e.continues = continues;
	}

	#write(sessionId: string, from: 'page' | 'agent', msg: unknown, t = this.now()) {
		const e = this.index.find((x) => x.sessionId === sessionId);
		if (!e) return;
		const lines = this.files.get(sessionId) ?? [];
		this.files.set(sessionId, lines);
		lines.push(JSON.parse(JSON.stringify({ t, from, agent: e.agent, msg })));
	}

	flush(sessionId: string) {
		const p = this.pending.get(sessionId);
		if (!p) return;
		this.pending.delete(sessionId);
		this.#write(sessionId, 'agent', { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: p.kind, content: { type: 'text', text: p.text } } } }, p.t);
	}

	pageSaid(message: any) {
		const sessionId = message?.params?.sessionId;
		const e = this.index.find((x) => x.sessionId === sessionId);
		if (!e) return;
		this.flush(sessionId);
		this.#write(sessionId, 'page', message);
		if (message.id !== undefined) this.prompts.set(String(message.id), sessionId);
		const title = promptTitle(message, this.marks);
		if (!e.title && title) e.title = title;
		e.updated = this.now();
	}

	agentSaid(message: any) {
		if (message?.method === 'session/update') {
			const sessionId = message.params?.sessionId;
			if (!this.index.some((x) => x.sessionId === sessionId)) return;
			const u = message.params?.update ?? {};
			const kind = u.sessionUpdate;
			if (kind === 'available_commands_update' || kind === 'usage_update' || kind === 'session_info_update') return;
			if ((kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') && u.content?.type === 'text' && typeof u.content.text === 'string') {
				const p = this.pending.get(sessionId);
				if (p && p.kind !== kind) this.flush(sessionId);
				const now = this.pending.get(sessionId) ?? { t: this.now(), kind, text: '' };
				now.text += u.content.text;
				this.pending.set(sessionId, now);
				return;
			}
			this.flush(sessionId);
			this.#write(sessionId, 'agent', message);
			return;
		}
		if (message?.method === undefined && message?.id !== undefined && message.result !== undefined) {
			const sessionId = this.prompts.get(String(message.id));
			if (!sessionId) return;
			this.prompts.delete(String(message.id));
			this.flush(sessionId);
			this.#write(sessionId, 'agent', message);
			const e = this.index.find((x) => x.sessionId === sessionId);
			if (e) e.updated = this.now();
		}
	}

	/** `_webacp/conversations` (record.rs list). */
	list() {
		for (const id of this.pending.keys()) this.flush(id);
		const index = this.index.filter((e) => (this.files.get(e.sessionId)?.length ?? 0) > 0);
		const rootOf = (e: RecordedEntry) => {
			let id = e.sessionId;
			for (let i = 0; i < 1000; i++) {
				const prev = index.find((x) => x.sessionId === id)?.continues;
				if (prev && index.some((x) => x.sessionId === prev)) id = prev;
				else break;
			}
			return id;
		};
		const threads = new Map<string, RecordedEntry[]>();
		for (const e of index) threads.set(rootOf(e), [...(threads.get(rootOf(e)) ?? []), e]);
		const out = [...threads].map(([root, members]) => {
			members.sort((a, b) => a.started - b.started);
			const first = members.find((m) => m.sessionId === root) ?? members[0]!;
			const latest = members.reduce((a, b) => (b.updated > a.updated ? b : a), first);
			const { continues: _c, titleBy: _t, ...item } = latest;
			return {
				...item,
				title: first.title || latest.title,
				...(first.titleBy ? { titleBy: first.titleBy } : {}),
				started: first.started,
				segments: members.map((m) => ({ sessionId: m.sessionId, agent: m.agent, file: m.file })),
			};
		});
		return out.sort((a, b) => b.updated - a.updated);
	}

	/** What a page that attaches now gets (record.rs `catch_up`): the lines written, and the merged chunk not written yet. */
	catchUp(sessionId: string): { lines: number; tail: any | null } | null {
		if (!this.index.some((x) => x.sessionId === sessionId)) return null;
		const p = this.pending.get(sessionId);
		return {
			lines: this.files.get(sessionId)?.length ?? 0,
			tail: p ? { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: p.kind, content: { type: 'text', text: p.text } } } } : null,
		};
	}

	/** `_webacp/conversations/rename` (record.rs `rename`): the name of the whole conversation, kept on its first segment. */
	rename(p: any): { sessionId: string; title: string; titleBy: 'person' | 'agent' } {
		const title = Array.from(String(p?.title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()).slice(0, 80).join('');
		if (!title) throw { code: -32602, message: 'The title is empty' };
		let e = this.index.find((x) => x.sessionId === p?.sessionId);
		if (!e) throw { code: -32602, message: `No conversation ${JSON.stringify(p?.sessionId)} in this app's folder` };
		for (let i = 0; i < 1000 && e.continues; i++) {
			const prev = this.index.find((x) => x.sessionId === e!.continues);
			if (!prev) break;
			e = prev;
		}
		const by = p?.by === 'agent' ? 'agent' : 'person';
		// The person's name is not changed by the agent: the call succeeds with what is kept.
		if (!(by === 'agent' && e.titleBy === 'person')) {
			e.title = title;
			e.titleBy = by;
		}
		return { sessionId: e.sessionId, title: e.title, titleBy: e.titleBy! };
	}

	/** `_webacp/conversations/read`. */
	read(p: any) {
		for (const id of this.pending.keys()) this.flush(id);
		const lines = this.files.get(p?.sessionId);
		if (!lines) throw { code: -32602, message: `No conversation ${JSON.stringify(p?.sessionId)} in this app's folder` };
		const offset = typeof p.offset === 'number' ? p.offset : 0;
		const limit = Math.min(10_000, Math.max(1, typeof p.limit === 'number' ? p.limit : this.pageSize));
		return { entries: lines.slice(offset, offset + limit), next: offset + limit < lines.length ? offset + limit : null };
	}
}

/** A Claude Code–shaped call of a page tool (as @agentclientprotocol/claude-agent-acp
 * reports it): `tool_call` with an empty rawInput, the input streamed as a growing
 * partial object in `tool_call_update`s, the page's permission and tools/call, the
 * result in `_meta.claudeCode.toolResponse`, then the final update with its status,
 * content and rawOutput. Returns the tools/call answer. */
export async function claudeTool(conn: Conn, sessionId: string, update: (u: any) => Promise<unknown>, name: string, args: Record<string, unknown>) {
	const id = `toolu_${Math.random().toString(36).slice(2, 10)}`;
	const meta = (extra: Record<string, unknown> = {}) => ({ claudeCode: { toolName: `mcp__webacp__${name}`, ...extra } });
	await update({ sessionUpdate: 'tool_call', toolCallId: id, title: `webacp: ${name}`, name: `mcp__webacp__${name}`, kind: 'other', status: 'pending', rawInput: {}, content: [], _meta: meta() });
	const keys = Object.keys(args);
	for (let i = 1; i <= keys.length; i++) {
		const partial = Object.fromEntries(keys.slice(0, i).map((k) => [k, args[k]]));
		await update({ sessionUpdate: 'tool_call_update', toolCallId: id, rawInput: partial, _meta: meta() });
	}
	await conn.request('session/request_permission', {
		sessionId,
		toolCall: { toolCallId: id, title: `webacp: ${name}`, kind: 'other', rawInput: args, _meta: meta() },
		options: [
			{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
			{ optionId: 'reject', name: 'Reject', kind: 'reject_once' },
		],
	});
	const r = await conn.request('_webacp/tools/call', { name, arguments: args });
	const result = r.result ?? { content: [{ type: 'text', text: r.error?.message ?? 'error' }], isError: true };
	const text = result.structuredContent ? JSON.stringify(result.structuredContent) : (result.content ?? []).map((c: any) => c.text ?? '').join('\n');
	const failed = !!r.error || result.isError === true;
	if (!failed) await update({ sessionUpdate: 'tool_call_update', toolCallId: id, _meta: meta({ toolResponse: text }) });
	await update({
		sessionUpdate: 'tool_call_update',
		toolCallId: id,
		status: failed ? 'failed' : 'completed',
		content: [{ type: 'content', content: { type: 'text', text: failed ? `\`\`\`\n${text}\n\`\`\`` : text } }],
		rawOutput: text,
		_meta: meta(),
	});
	return r;
}

// ---- A scripted agent for the chat page (dev.ts --fake-agent, tests/e2e.ts) ------------------
//
// Plays a language tutor over the chat engine's protocol (the handlers of
// chatAgent below, which it installs). Per prompt:
//   a UI event `check_answer`   a thought and a ui_patch of the lesson (answered in the block only)
//   a UI event `explain`        a thought, a read, an explanation (new content: an origin line)
//   a UI event `save_progress`  a file written and a ui_patch (silent work: one muted line)
//   (the lesson's Listen button is a `speak` action: it never reaches the agent)
//   text containing "quiz"      a thought, a read, a title, a rich reply, a refused ui_render
//                               (unknown icon), ui_guide, the quiz block
//   a UI event `check_quiz`     feedback patched in; the first time also a ui_ask question
//   text containing "save"      a permission request to write a file; on "allow" an edit
//                               tool row with a diff, then a ui_patch
//   text containing "story"     a long reply, streamed slowly until it ends or is stopped
//   any other first message     a thought, a read tool row, a rich reply (table + code)
//                               and the lesson as a GenUI block (ui_render)
//   later messages              a short rich reply
// Lines starting with "!" go to chatAgent's test commands instead.

/** The device's context block in front of a session's first prompt (World.toAgent). */
const isDeviceContext = (b: any) => b?.type === 'text' && String(b.text).startsWith('<webacp-context>');

/** The page's own prompt, kept beside what the device made of it (World.toAgent). */
const PAGE_PROMPT = Symbol('page prompt');

/** A prompt the agent got: `prompts` keeps what the page sent (its context marks too), `seen` what the agent got. */
function beginPrompt(state: ChatAgentState, conn: Conn, p: any, cancelled: Set<Conn>, delay?: number) {
	const prompt = Array.isArray(p.prompt) ? p.prompt : [];
	state.prompts.push({ sessionId: p.sessionId, prompt: Array.isArray(p[PAGE_PROMPT]) ? p[PAGE_PROMPT] : prompt.filter((b: any) => !isDeviceContext(b)) });
	state.seen.push({ sessionId: p.sessionId, prompt });
	cancelled.delete(conn);
	const log = state.log.get(p.sessionId) ?? [];
	state.log.set(p.sessionId, log);
	// Replay every text block on session/load, including the device's context
	// in front of a session's first prompt and the page's guide.
	for (const b of p.prompt ?? []) if (b?.type === 'text') log.push({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: String(b.text) } });
	return async (update: any) => {
		log.push(update);
		await conn.emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: p.sessionId, update } });
		if (delay !== undefined) await Bun.sleep(delay);
	};
}

function promptText(p: any): string[] {
	return (p.prompt ?? []).filter((b: any) => b.type === 'text' && !String(b.text).startsWith('<genui-guide>') && !isDeviceContext(b)).map((b: any) => String(b.text));
}

function writeOptions() {
	return [
		{ optionId: 'always', name: 'Always allow', kind: 'allow_always' },
		{ optionId: 'once', name: 'Allow', kind: 'allow_once' },
		{ optionId: 'no', name: 'Reject', kind: 'reject_once' },
	];
}

const QUESTIONS = [
	{ de: 'Ich lerne jeden Tag.', en: 'i learn every day' },
	{ de: 'Wir essen zusammen.', en: 'we eat together' },
	{ de: 'Das Wetter ist schön.', en: 'the weather is nice' },
];

function lesson() {
	return {
		version: 1,
		id: 'lesson',
		revision: 1,
		title: 'German practice',
		state: { answer: '', progress: 0, step: 0, feedback: '', tone: 'info', sentence: QUESTIONS[0]!.de },
		root: {
			id: 'root',
			type: 'card',
			title: 'Translate this sentence',
			children: [
				{ id: 'progress', type: 'progress', label: 'Lesson progress', value: { bind: 'progress' } },
				{ id: 'question', type: 'text', size: 'lg', text: `“${QUESTIONS[0]!.de}”` },
				{
					id: 'tools',
					type: 'row',
					children: [
						// Read aloud in the page: no agent turn, nothing in the conversation.
						{ id: 'listen', type: 'button', variant: 'secondary', icon: 'volume-2', text: 'Listen', action: { type: 'speak', text: { bind: 'sentence' }, lang: 'de-DE' } },
						// Needs the agent's judgement, and its answer is new content: an origin line, then the text.
						{ id: 'explain', type: 'button', variant: 'ghost', text: 'Explain', action: { type: 'dispatch', name: 'explain', label: { text: 'Asked about “{sentence}”' }, payload: { sentence: { bind: 'sentence' } } } },
						// Silent work: a file written and the block patched, nothing to read (a muted line; repeats merge).
						{ id: 'keep', type: 'button', variant: 'ghost', text: 'Save progress', action: { type: 'dispatch', name: 'save_progress', label: 'Saved my progress' } },
					],
				},
				{
					id: 'answer-form',
					type: 'form',
					submit: { type: 'dispatch', name: 'check_answer', label: { text: 'Checked “{answer}”' }, payload: { answer: { bind: 'answer' } } },
					children: [
						{ id: 'answer', type: 'input', bind: 'answer', label: 'Your translation', placeholder: 'Type in English' },
						{ id: 'check', type: 'button', submit: true, text: { if: { bind: '$busy' }, then: 'Checking…', else: 'Check' } },
					],
				},
				{ id: 'feedback', type: 'alert', tone: { bind: 'tone' }, text: { bind: 'feedback' }, visible: { ne: [{ bind: 'feedback' }, ''] } },
			],
		},
	};
}

function quiz(icon: string) {
	return {
		version: 1,
		id: 'quiz',
		revision: 1,
		title: 'German quiz',
		state: { answer: '', feedback: '' },
		root: {
			id: 'root',
			type: 'card',
			title: 'Translate this sentence',
			children: [
				{ id: 'icon', type: 'icon', name: icon },
				{ id: 'question', type: 'text', size: 'lg', text: `“${QUESTIONS[0]!.de}”` },
				{
					id: 'quiz-form',
					type: 'form',
					submit: { type: 'dispatch', name: 'check_quiz', label: { text: 'Checked “{answer}”' }, payload: { answer: { bind: 'answer' } } },
					children: [
						{ id: 'answer', type: 'input', bind: 'answer', label: 'Your translation', placeholder: 'Type in English' },
						{ id: 'check', type: 'button', submit: true, text: 'Check' },
					],
				},
				{ id: 'feedback', type: 'alert', tone: 'info', text: { bind: 'feedback' }, visible: { ne: [{ bind: 'feedback' }, ''] } },
			],
		},
	};
}

const INTRO = `Let's practise German. Here is today's plan:

| Step | What | Minutes |
| --- | --- | --- |
| 1 | Warm-up sentences | 3 |
| 2 | Translation drill | 5 |
| 3 | Review of mistakes | 2 |

I keep your progress in this app's folder on your computer:

\`\`\`json
{ "level": "A2", "streak": 3, "weak": ["dative", "word order"] }
\`\`\`

Translate the sentence below and press **Check**.`;

const STORY = Array.from({ length: 80 }, (_, i) => `Sentence ${i + 1} of a long story about a cat who learns German. `).join('');

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
const block = (text: string, tag: string) => {
	const m = text.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
	return m ? JSON.parse(m[1]!) : null;
};

/** An app's sample cards by language: what the scripted agent shows for it (its landing page's `play.<lang>.json`). */
export type DemoCards = { en?: Record<string, unknown>; zh?: Record<string, unknown> };
/** The cards of an app directory; none for the language coach, whose lesson is scripted below. */
export async function demoCards(appDir: string): Promise<DemoCards | undefined> {
	const read = async (name: string) => {
		const file = Bun.file(join(appDir, name));
		return (await file.exists()) ? await file.json().catch(() => undefined) : undefined;
	};
	if ((await read('app.json'))?.id === 'language-studio') return undefined;
	const [en, zh] = await Promise.all([read('play.en.json'), read('play.zh.json')]);
	return en || zh ? { en, zh } : undefined;
}

/** Makes `world` answer like a tutor agent (see above); `delay` paces the streaming. */
export function scriptAgent(world: World, delay = 120, o: { tasks?: boolean; push?: boolean; cards?: DemoCards } = {}) {
	const state = chatAgent(world, { delay: 2, ...o });
	if (o.tasks) {
		// A fake computer that "runs" a task: started (by `_webacp/tasks/run`), it ends a few seconds later with a result.
		const start = state.startTask;
		state.startTask = (id) => {
			start(id);
			setTimeout(() => state.tasks.has(id) && state.finishTask(id, { summary: `Ran “${state.tasks.get(id).title}” on the fake computer: nothing real was done.` }), 2500);
		};
	}
	const commands = world.handlers['session/prompt']!;
	const taught = new Set<string>();
	const quizzed = new Set<string>();
	// The step this agent set last, per session: events carry only the state that changed since.
	const steps = new Map<string, number>();
	const stopped = new Set<Conn>();
	const notified = world.notified;
	world.notified = (message, conn) => {
		if (message.method === 'session/cancel') stopped.add(conn);
		notified?.(message, conn);
	};
	world.handlers['session/prompt'] = async (p, conn, message) => {
		const texts = promptText(p);
		if (texts.join('\n').split('\n').some((l) => l.startsWith('!'))) return commands(p, conn, message);
		if (!conn.run) throw { code: -32002, message: 'No agent is running' };
		const update = beginPrompt(state, conn, p, stopped);
		const say = async (words: string, pace = delay / 6) => {
			for (const part of words.match(/[\s\S]{1,24}/g) ?? []) {
				if (stopped.has(conn)) return;
				await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: part } });
				await Bun.sleep(pace);
			}
		};
		const think = async (words: string) => {
			await update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: words } });
			await Bun.sleep(delay * 2);
		};
		// As Claude Code reports page tools: input streamed, result in _meta (claudeTool).
		const pageTool = async (name: string, args: Record<string, unknown>) => (await claudeTool(conn, p.sessionId, update, name, args)).result?.structuredContent;
		// Claude Code's Read: a placeholder title, then the path, then the content.
		const read = async (path: string, content: string) => {
			const id = `toolu_r${Math.random().toString(36).slice(2, 8)}`;
			await update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Read File', name: 'Read', kind: 'read', status: 'pending', rawInput: {}, content: [], locations: [], _meta: { claudeCode: { toolName: 'Read' } } });
			await update({ sessionUpdate: 'tool_call_update', toolCallId: id, title: `Read ${path}`, rawInput: { file_path: path }, locations: [{ path }], _meta: { claudeCode: { toolName: 'Read' } } });
			await Bun.sleep(delay);
			await update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: content } }], rawOutput: content, _meta: { claudeCode: { toolName: 'Read' } } });
		};
		const text = texts.join('\n');
		const event = block(text, 'genui-event');
		const context = block(text, 'genui-context');
		let stopReason = 'end_turn';
		if (event?.name === 'check_quiz') {
			await think('Checking the quiz answer…');
			const answer = String(event.payload?.answer ?? event.state?.answer ?? '');
			const right = norm(answer) === QUESTIONS[0]!.en;
			if (!quizzed.has(p.sessionId)) {
				quizzed.add(p.sessionId);
				await say(right ? 'Good. One question before we go on.' : 'Close. One question before we go on.');
				await pageTool('ui_patch', { patch: { type: 'patch', document: 'quiz', baseRevision: event.revision, operations: [{ op: 'setState', path: 'feedback', value: right ? 'Correct — well done.' : `Not quite: “${QUESTIONS[0]!.en}”.` }] } });
				const choice = await pageTool('ui_ask', { title: 'Ready for more?', message: 'Shall we add **three more** sentences?', options: ['Yes', 'Later'] });
				await say(`You chose: ${choice?.choice ?? 'nothing'}.`);
			} else {
				await say('Checked again.');
				await pageTool('ui_patch', { patch: { type: 'patch', document: 'quiz', baseRevision: event.revision, operations: [{ op: 'setState', path: 'feedback', value: `Checked again: “${answer}”.` }] } });
			}
		} else if (!event && /\bquiz\b/i.test(text)) {
			await think('A short quiz: read the notes, name the conversation, then the block.');
			await read('data/progress.json', '{ "level": "A2" }');
			await pageTool('set_conversation_title', { title: 'German quiz' });
			await say(INTRO);
			// A first try with an icon that does not exist: refused, the guide read, then right.
			await pageTool('ui_render', { document: quiz('no-such-icon') });
			await pageTool('ui_guide', { topic: 'icons' });
			await pageTool('ui_render', { document: quiz('book-open') });
			await say('Answer below.');
		} else if (event?.name === 'check_answer') {
			await think('Comparing the answer with the sentence…');
			const step = Number(event.state?.step ?? event.changed?.step ?? steps.get(p.sessionId) ?? 0);
			const q = QUESTIONS[step % QUESTIONS.length]!;
			const right = norm(event.payload?.answer ?? event.state?.answer) === q.en;
			const next = (step + 1) % QUESTIONS.length;
			steps.set(p.sessionId, next);
			// Answered in the block only: nothing to say in the conversation.
			await pageTool('ui_patch', {
				patch: {
					type: 'patch',
					document: 'lesson',
					baseRevision: event.revision,
					operations: [
						{ op: 'setState', path: 'feedback', value: right ? 'Correct — well done.' : `Not quite: “${q.en}”.` },
						{ op: 'setState', path: 'tone', value: right ? 'success' : 'warning' },
						{ op: 'setState', path: 'progress', value: Math.min(1, (step + 1) / QUESTIONS.length) },
						{ op: 'setState', path: 'step', value: next },
						{ op: 'setState', path: 'answer', value: '' },
						{ op: 'setState', path: 'sentence', value: QUESTIONS[next]!.de },
						{ op: 'setProps', id: 'question', props: { text: `“${QUESTIONS[next]!.de}”` } },
					],
				},
			});
		} else if (event?.name === 'save_progress') {
			const id = `s${Math.random().toString(36).slice(2, 8)}`;
			const progress = JSON.stringify({ step: steps.get(p.sessionId) ?? 0, saved: true }, null, 2);
			await update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Write data/progress.json', kind: 'edit', status: 'in_progress', rawInput: { file_path: 'data/progress.json' }, content: [{ type: 'diff', path: 'data/progress.json', oldText: null, newText: progress }] });
			await Bun.sleep(delay);
			await update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' });
			await pageTool('ui_patch', { patch: { type: 'patch', document: 'lesson', baseRevision: event.revision, operations: [{ op: 'setState', path: 'feedback', value: 'Progress saved.' }, { op: 'setState', path: 'tone', value: 'info' }] } });
		} else if (event?.name === 'explain') {
			// A question only the agent can answer: new content in the conversation.
			await think('Looking up the grammar of the sentence…');
			await read('data/grammar.md', '# Word order\nThe verb comes second.');
			const sentence = String(event.payload?.sentence ?? '');
			await say(`**${sentence}** — in a German main clause the verb comes second: *${sentence.split(' ').slice(0, 2).join(' ')}* …`);
		} else if (!event && /\bsave\b/i.test(text)) {
			await say('I will write your progress to data/progress.json.');
			const before = JSON.stringify({ step: 0 }, null, 2);
			const after = JSON.stringify({ step: context?.state?.step ?? 1, saved: true }, null, 2);
			const answer = await conn.request('session/request_permission', {
				sessionId: p.sessionId,
				toolCall: { toolCallId: 'w1', title: 'Write data/progress.json', kind: 'edit', rawInput: { file_path: 'data/progress.json', content: after } },
				options: writeOptions(),
			});
			const allowed = answer.result?.outcome?.optionId === 'once' || answer.result?.outcome?.optionId === 'always';
			if (allowed) {
				const id = `e${Math.random().toString(36).slice(2, 8)}`;
				await update({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Edit data/progress.json', kind: 'edit', status: 'in_progress', rawInput: { file_path: 'data/progress.json' }, content: [{ type: 'diff', path: 'data/progress.json', oldText: before, newText: after }] });
				await Bun.sleep(delay);
				await update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' });
			}
			await say(allowed ? ' Saved.' : ' Not saved.');
			if (taught.has(p.sessionId)) {
				const doc = await pageTool('ui_get', { document: 'lesson' });
				await pageTool('ui_patch', {
					patch: { type: 'patch', document: 'lesson', baseRevision: doc?.revision ?? context?.revision ?? 1, operations: [{ op: 'setState', path: 'feedback', value: allowed ? 'Progress saved.' : 'Progress not saved.' }, { op: 'setState', path: 'tone', value: 'info' }] },
				});
			}
		} else if (!event && /\bstory\b/i.test(text)) {
			await say(STORY, delay / 2);
			if (stopped.has(conn)) stopReason = 'cancelled';
		} else if (o.cards && !event) {
			// Not the language coach: the app's own card, and no pretending that anything was read.
			const zh = /[\u4e00-\u9fff]/.test(texts.at(-1) ?? '');
			const card = (zh ? o.cards.zh : o.cards.en) ?? o.cards.en ?? o.cards.zh;
			if (card && !taught.has(p.sessionId)) {
				taught.add(p.sessionId);
				await say(zh ? '这是 `--fake-agent` 的脚本 agent，它什么都没有读。下面是这个应用的示例卡片；换成你自己的 agent，卡片会根据你说的来做。' : 'This is the scripted agent of `--fake-agent`: it has read nothing. Below is the app’s sample card. Your own agent makes one from what you ask.');
				await pageTool('ui_render', { document: card });
			} else await say(zh ? '脚本 agent 只有这一张卡片。' : 'The scripted agent has only that one card.');
		} else if (!taught.has(p.sessionId)) {
			taught.add(p.sessionId);
			await think('The person wants to practise. I will check their notes, then start with three short sentences.');
			await read('data/progress.json', '{ "level": "A2", "streak": 3 }');
			await say(INTRO);
			await pageTool('ui_render', { document: lesson() });
		} else {
			await say(`Noted: **${texts.at(-1)?.replace(/\n\n<genui-context>[\s\S]*$/, '').slice(0, 200) ?? ''}**. Shall we go on with the drill?`);
		}
		await conn.emit({ jsonrpc: '2.0', id: message.id, result: { stopReason } });
		return DEFER;
	};
	return state;
}

// ---- A scripted chat agent (tests/chat*.test.ts) --------------------------------------------
//
// Prompts are read for lines starting with "!" (the last text block wins; the
// first prompt's guide block is ignored):
//   !say <text>            agent_message_chunk(s) (\\n: a line break)         !think <text>   a thought
//   !tool <name> <json>    a page tool call (permission, tools/call, update), result in state.toolResults
//   !claude <name> <json>  the same, shaped as Claude Code reports it (claudeTool)
//   !cancel-tool <name> <json>  the same, cancelled by the agent after 40 ms
//   !permission [kind]     a permission request (answer in state.permissionAnswers)
//   !expire                a permission request the device expires after 30 ms
//   !plan  !diff  !image  !mode  !config  !transcript <text>
//   !update <json>         any session/update (e.g. usage_update, available_commands_update)
//   !slow                  waits for session/cancel (≤ 3 s)
//   !drop                  the connection drops mid-turn; the rest goes to the parked buffer
//   !wait <ms>             a pause mid-turn (a page reloads meanwhile: the rest is buffered)
//   !exit                  the agent exits (agent_exited)
//   !noagent               answers "No agent is running" once (as after a device restart)
//   !stop <reason>         the turn ends with that stopReason
//   !fail <message>        the agent answers the prompt with an error (-32603)
// Anything else: "You said: <text>".

export interface ChatAgentState {
	log: Map<string, any[]>;
	/** The prompts the page sent (with their context marks; without the device's `<webacp-context>`). */
	prompts: { sessionId: string; prompt: any[] }[];
	/** The prompts as the agent got them: a session's first with the device's `<webacp-context>` in front. */
	seen: { sessionId: string; prompt: any[] }[];
	/** What each session's agent reads as the `webacp` MCP server's instructions (mcp.rs `initialize`):
	 * the device's folder text, then the page's registered instructions. Session id → text. */
	instructions: Map<string, string>;
	/** What `_webacp/workspace/setup` keeps, per app folder (`.webacp/setup.json`, 0.3.13+). */
	appSetup: Map<string, { rules: string; upkeep: { prompt: string; writable: string[]; readOnly: string[] } }>;
	news: any[];
	loads: any[];
	inits: any[];
	options: any[];
	modes: { currentModeId: string; availableModes: { id: string; name: string }[] };
	denied: string[];
	recorded: any[];
	records: Map<string, any[]>;
	/** Files on the computer for `_webacp/file/read`: path → `{mime, text | base64 | bytes, name?, modified?, folder?}`. */
	files: Map<string, any>;
	/** The `_webacp/file/read` requests the device got. */
	fileReads: any[];
	goals: any[];
	proposals: any[];
	answers: any[];
	roots: string[];
	lockRoots: boolean;
	speaks: string[];
	/** 0.10+: what the page asked the computer to read aloud (`_webacp/speech/say`). */
	says: any[];
	warms: number;
	stops: number;
	cancels: number;
	registered: any[];
	toolResults: any[];
	/** Commands ("!…" lines) that answer the next UI events instead of "Got the event." (null: that). */
	onEvent: string | null;
	permissionAnswers: any[];
	resumes: any[];
	/** Attaches and renames (the unreleased `terminals` patch) and revocations (accounts, 0.4+) the device got. */
	attaches: any[];
	renames: any[];
	revokes: any[];
	noAgentOnce: boolean;
	limit: number;
	/** The device's version (default 0.9.0). What it does follows the release: speech on the device before 0.7,
	 * the built-in goal loop before 0.8, `_webacp/workspace/write` from 0.8, reading files in parts and refusing
	 * files with secrets from 0.9 (PROTOCOL.md §3.8, §3.11, §3.12). */
	version: string;
	workspace: string | null | undefined;
	/** Calls of the goal-loop methods (also on a 0.8 device, where they answer -32601). */
	goalCalls: number;
	/** `_webacp/workspace/setup` and `_webacp/workspace/write` the device got (0.3.13 / 0.8). */
	setups: any[];
	written: { path: string; content: string }[];
	/** Voice messages a 0.7+ device saved for the agent to transcribe (§3.8). */
	voiceFiles: string[];
	/** Voice calls (webacp docs/notes/voice-call.md): `_webacp/voice/call` and `next` as the page sent them. */
	voiceCalls: { method: string; params: any }[];
	/** Scheduled tasks and push (the unreleased `tasks-push` patch; `chatAgent(world, {tasks, push})`): the
	 * app's tasks, the `_webacp/tasks*` and `_webacp/push/*` requests the device got, the subscriptions it
	 * holds, and the push messages it sent (to browsers without a channel at that moment). */
	tasks: Map<string, any>;
	taskCalls: { method: string; params: any }[];
	pushSubs: any[];
	pushed: { endpoint: string; payload: any }[];
	/** A run of a task begins (the clock, or `_webacp/tasks/run`). */
	startTask(id: string): void;
	/** The run ends: its result, its recorded conversation, the notifications and the pushes. */
	finishTask(id: string, result?: { status?: 'done' | 'needs_you' | 'failed'; summary?: string; refused?: string[]; sessionId?: string | null; contained?: boolean }): void;
}

/** Whether a file, by its path inside a shared folder, likely holds passwords or keys: never sent to
 * pages from 0.9 (channel.rs `sensitive`, PROTOCOL.md §3.12 at 0.9.0). */
export function holdsSecrets(path: string): boolean {
	const folders = ['.ssh', '.gnupg', '.aws', '.azure', '.gcloud', '.kube', '.docker', '.git', '.password-store'];
	const names = ['.netrc', '.npmrc', '.pypirc', '.pgpass', '.git-credentials', '.htpasswd', 'credentials', 'credentials.json', 'secrets.json', 'secrets.yaml', 'secrets.yml', 'service-account.json', 'auth.json'];
	const endings = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.kdbx', '.ovpn', '.gpg', '.asc'];
	const parts = path.split('/').filter(Boolean).map((x) => x.toLowerCase());
	const file = parts.pop();
	if (file === undefined) return false;
	if (parts.some((f) => folders.includes(f)) || names.includes(file)) return true;
	const example = ['.example', '.sample', '.template', '.dist'].some((e) => file.endsWith(e));
	return (
		((file === '.env' || file.startsWith('.env.') || file.endsWith('.env')) && !example) ||
		['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'].some((k) => file.startsWith(k)) ||
		(endings.some((e) => file.endsWith(e)) && !file.endsWith('.pub.asc'))
	);
}

/** `version` ≥ `min` (major.minor.patch). */
export function versionAtLeast(version: string, min: string): boolean {
	const parts = (v: string) => v.split('.').map((n) => parseInt(n, 10) || 0);
	const [a, b] = [parts(version), parts(min)];
	for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
	return true;
}

const MODES = [
	{ id: 'default', name: 'Ask' },
	{ id: 'acceptEdits', name: 'Accept edits' },
	{ id: 'bypassPermissions', name: 'Bypass' },
];
const OPTIONS = () => [
	{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'sonnet', options: [{ group: 'All', name: 'All', options: [{ value: 'sonnet', name: 'Sonnet' }, { value: 'opus', name: 'Opus', description: 'Bigger' }] }] },
	{ id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: 'medium', options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }] },
	{ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default', options: [] },
];

export function chatAgent(world: World, o: { loadSession?: boolean; promptCaps?: Record<string, boolean>; limit?: number; version?: string; workspace?: string | null | false; speech?: boolean; delay?: number; calls?: boolean; tasks?: boolean; push?: boolean; languages?: string[]; sayFails?: boolean } = {}): ChatAgentState {
	const state: ChatAgentState = {
		log: new Map(),
		prompts: [],
		seen: [],
		instructions: new Map(),
		appSetup: new Map(),
		news: [],
		loads: [],
		inits: [],
		options: OPTIONS(),
		modes: { currentModeId: 'default', availableModes: MODES },
		denied: [],
		recorded: [],
		records: new Map(),
		files: new Map(),
		fileReads: [],
		goals: [],
		proposals: [],
		answers: [],
		roots: ['/home/u/projects'],
		lockRoots: false,
		speaks: [],
		says: [],
		warms: 0,
		stops: 0,
		cancels: 0,
		tasks: new Map(),
		taskCalls: [],
		pushSubs: [],
		pushed: [],
		startTask: () => {},
		finishTask: () => {},
		registered: [],
		toolResults: [],
		onEvent: null,
		permissionAnswers: [],
		resumes: [],
		attaches: [],
		renames: [],
		revokes: [],
		noAgentOnce: false,
		limit: o.limit ?? 4,
		// The released device of today (0.9.0); tests of older devices name theirs.
		version: o.version ?? '0.9.0',
		// false: a device without app folders (< 0.2): no `workspace` field at all.
		workspace: o.workspace === undefined ? '/home/u/webacp-apps/genui.test' : o.workspace === false ? undefined : o.workspace,
		goalCalls: 0,
		setups: [],
		written: [],
		voiceFiles: [],
		voiceCalls: [],
	};
	world.chat = state;
	const since = (min: string) => versionAtLeast(state.version, min);
	/** The device speaks and transcribes itself (before 0.7, and `speech` not turned off). */
	const deviceSpeech = () => o.speech !== false && !since('0.7.0');
	const takesAudio = () => !!(o.promptCaps ?? {}).audio;
	// 0.7+: an audio block for an agent that does not take audio is saved and becomes a note (crates/webacp-cli/src/speech/voice.rs).
	world.devicePrompt = (message) => {
		if (!since('0.7.0') || takesAudio() || !Array.isArray(message.params?.prompt)) return message;
		const prompt = message.params.prompt.map((b: any) => {
			if (b?.type !== 'audio') return b;
			const path = `/tmp/webacp/voice/voice-${state.voiceFiles.length + 1}.wav`;
			state.voiceFiles.push(path);
			return { type: 'text', text: `[The person sent a voice message instead of typing. It is saved at ${path} (${b.mimeType ?? 'audio/wav'}). Transcribe it locally and treat the words as what they said to you.]` };
		});
		return { ...message, params: { ...message.params, prompt } };
	};
	const missing = (method: string) => fail(-32601, `Unknown webacp method ${method}`);
	world.recording = !!state.workspace;
	const delay = o.delay ?? 2;
	const fail = (code: number, message: string) => ({ code, message });
	// Agents that run now (parked ones do not count); with the unreleased `terminals` patch several pages share one.
	const running = () => (world.options.terminals ? world.runs04.filter((r) => !r.ended && r.terminals.length).length : world.conns.filter((c) => c.run && !c.gone).length);
	const cancelled = new Set<Conn>();
	world.notified = (message, conn) => {
		if (message.method === 'session/cancel') {
			state.cancels++;
			cancelled.add(conn);
		}
	};
	const h = world.handlers;
	h['_webacp/info'] = (_p, conn) => ({
		device: conn.deviceId || world.device.id,
		name: world.deviceNames.get(conn.deviceId) ?? world.options.deviceName ?? 'test-mac',
		version: state.version,
		agents: [
			{ id: 'claude', name: 'Claude Code', command: 'npx', deniedModes: state.denied, available: true },
			{ id: 'codex', name: 'Codex', command: 'npx', deniedModes: [], available: true },
			{ id: 'goose', name: 'goose', command: 'goose', deniedModes: [], available: false },
		],
		roots: state.roots,
		running: conn.run ? { run: 0, agent: conn.agent, sessions: conn.sessionIds } : null,
		parked: world.parked.filter((p) => p.key === conn.key).map(({ conn: _c, key: _k, ...p }) => p),
		limits: { agents: state.limit, runningAgents: running() },
		lockRoots: state.lockRoots,
		// 0.7+: `{engine: null}` always (§3.1); before, the device's own voice unless turned off here.
		// A device with the unreleased voice-call patch: speech installed, calls taken.
		// 0.10+: speech made on the computer (`_webacp/speech/*`), with the languages installed (none
		// when `speech: false`); `calls`: also the unreleased voice-call patch.
		...(o.calls
			? { speech: { engine: 'webacp-speech', languages: ['en'], call: { rate: 16000 } } }
			: since('0.10.0')
				? { speech: { engine: 'webacp-speech', languages: o.speech === false ? [] : (o.languages ?? ['en']) } }
				: since('0.7.0')
					? { speech: { engine: null } }
					: o.speech === false
						? {}
						: { speech: { engine: 'say' } }),
		// 0.5+: whether this page may manage the computer (§2.9): never for an app page.
		...(since('0.5.0') ? { manage: false } : {}),
		...(state.workspace === undefined ? {} : { workspace: state.workspace }),
	});
	h['_webacp/tools/register'] = (p, conn) => {
		state.registered.push(p);
		conn.instructions = typeof p?.instructions === 'string' ? Array.from(p.instructions).slice(0, 8000).join('') : null;
		return { registered: p.tools.length };
	};
	// What the device tells a session's agent about the app's folder at its setup (0.3.5+; channel.rs
	// `session_setup`, workspace/mod.rs `instructions` / `instructions_elsewhere`): in the folder, its
	// rules and then the app's own (`workspace/setup`); elsewhere, where the app's data goes, without
	// the app's rules. In front of the session's first prompt (World.toAgent) and at the start of the
	// MCP server's instructions, followed by the page's (mcp.rs `initialize`).
	const appFolder = () => state.workspace ?? '/home/u/webacp-apps/genui.test';
	const tellSession = (conn: Conn, sessionId: string, cwd: unknown) => {
		if (!state.workspace || !since('0.3.5')) return;
		const dir = appFolder();
		const inside = typeof cwd === 'string' && (cwd === dir || cwd.startsWith(`${dir}/`));
		const rules = state.appSetup.get(dir)?.rules ?? '';
		const text = inside
			? `This session works in the data folder of the web app at ${conn.app}: ${dir}. Read AGENTS.md there before reading or changing any data.${rules ? `\n\nThe app's own rules for this folder:\n${rules}` : ''}`
			: `The web app at ${conn.app} keeps its own data in its data folder: ${dir}. This session works in ${String(cwd)}, which holds the person's project files, not the app's data.`;
		conn.contextDue.set(sessionId, text);
		const page = conn.instructions === null ? [] : ['Tools provided by the web app the person is using right now; they run in that page.', `The page says:\n${conn.instructions}`];
		state.instructions.set(sessionId, [text, ...page].join('\n\n'));
	};
	h['_webacp/workspace'] = () => ({ path: state.workspace ?? '/home/u/webacp-apps/genui.test', created: false });
	h.initialize = (p, conn) => {
		if (conn.run) throw fail(-32001, 'This channel already runs an agent');
		if (state.limit && running() >= state.limit) throw fail(-32002, `The computer already runs ${state.limit} agents`);
		state.inits.push(p);
		conn.run = true;
		conn.stopped = false;
		conn.agent = p?._meta?.webacp?.agent ?? 'claude';
		return { protocolVersion: 1, agentInfo: { name: 'fake', title: 'Fake Agent' }, agentCapabilities: { loadSession: o.loadSession ?? true, promptCapabilities: o.promptCaps ?? { image: true, audio: false, embeddedContext: true } } };
	};
	const sessionResult = () => ({ modes: { ...state.modes }, configOptions: state.options });
	h['session/new'] = (p, conn) => {
		if (!conn.run) throw fail(-32002, 'No agent is running');
		const id = `s${++world.sessions}`;
		conn.sessionIds.push(id);
		tellSession(conn, id, p?.cwd);
		world.recorderOf(conn)?.begin(id, conn.agent, p?.cwd, p?._meta?.webacp?.continues);
		state.news.push(p);
		state.log.set(id, []);
		for (const c of Array.isArray(p.configOptions) ? p.configOptions : []) {
			const option = state.options.find((x) => x.id === c.configId);
			if (option && option.id !== 'model') option.currentValue = c.value; // the model is set after (an agent that ignores setup options)
		}
		return { sessionId: id, ...sessionResult() };
	};
	h['session/load'] = async (p, conn) => {
		if (!conn.run) throw fail(-32002, 'No agent is running');
		const log = state.log.get(p.sessionId);
		if (!log) throw fail(-32603, 'Session not found');
		state.loads.push(p);
		for (const u of log) await conn.notify('session/update', { sessionId: p.sessionId, update: u });
		conn.sessionIds.push(p.sessionId);
		tellSession(conn, p.sessionId, p?.cwd);
		world.recorderOf(conn)?.begin(p.sessionId, conn.agent);
		return sessionResult();
	};
	h['session/set_config_option'] = (p) => {
		const option = state.options.find((x) => x.id === p.configId);
		if (!option) throw fail(-32602, 'unknown option');
		option.currentValue = p.value;
		return { configOptions: state.options };
	};
	h['session/set_mode'] = (p) => {
		if (state.denied.includes(p.modeId)) throw fail(-32001, `The mode ${p.modeId} is not allowed on this computer`);
		state.modes.currentModeId = p.modeId;
		return {};
	};
	h['_webacp/stop'] = (_p, conn) => {
		const was = conn.run;
		conn.run = false;
		conn.stopped = true;
		conn.sessionIds = [];
		state.stops++;
		return { stopped: was };
	};
	h['_webacp/resume'] = async (p, conn, message) => {
		const at = world.parked.findIndex((r) => r.key === conn.key && (p?.run === undefined || r.run === p.run));
		if (at < 0) throw fail(-32002, `Run ${p?.run} cannot be resumed (it ended, or belongs to another page)`);
		const [run] = world.parked.splice(at, 1);
		state.resumes.push(p);
		conn.run = true;
		conn.agent = run.agent;
		conn.sessionIds = [...run.sessions];
		const old: Conn | undefined = run.conn;
		const buffered = old ? old.buffer.splice(0) : [];
		if (old) {
			old.movedTo = conn;
			// Requests the agent made before (a permission it still waits for) are answered here now.
			for (const [id, resolve] of old.pending) conn.pending.set(id, resolve);
			conn.next = Math.max(conn.next, old.next);
		}
		await conn.respond(message.id, { run: { run: run.run, agent: run.agent, sessions: run.sessions }, initialize: { agentInfo: { title: 'Fake Agent' }, agentCapabilities: { promptCapabilities: { image: true } } }, buffered: buffered.length });
		for (const m of buffered) await conn.send(m);
		return DEFER;
	};
	h['_webacp/conversations'] = (_p, conn) => ({ conversations: [...(world.recorderOf(conn)?.list() ?? []), ...state.recorded] });
	h['_webacp/conversations/read'] = (p, conn) => {
		const recorder = world.recorderOf(conn);
		if (!state.records.has(p.sessionId) && recorder?.files.has(p.sessionId)) return recorder.read(p);
		const all = state.records.get(p.sessionId) ?? [];
		const offset = p.offset ?? 0;
		const limit = 2; // small pages: paging is exercised
		return { entries: all.slice(offset, offset + limit), next: offset + limit < all.length ? offset + limit : null };
	};
	h['_webacp/folders'] = (p) => {
		if (!p.path) return { path: null, parent: null, folders: state.roots.map((r) => ({ name: r.split('/').pop(), path: r })), home: '/home/u' };
		if (!state.roots.some((r) => p.path.startsWith(r))) throw fail(-32001, 'not in a shared folder');
		return { path: p.path, parent: p.path.split('/').slice(0, -1).join('/'), folders: [{ name: 'site', path: `${p.path}/site` }] };
	};
	h['_webacp/folders/create'] = (p) => ({ name: p.name, path: `${p.parent}/${p.name}` });
	h['_webacp/browse'] = () => {
		if (state.lockRoots) throw fail(-32001, 'locked');
		return { path: null, parent: null, folders: [{ name: 'u', path: '/home/u', shared: false, kind: 'home' }] };
	};
	h['_webacp/roots/add'] = (p) => {
		if (state.lockRoots) throw fail(-32001, 'locked');
		const added = p.path.replace(/^~/, '/home/u');
		state.roots = [...state.roots, added];
		return { roots: state.roots, added };
	};
	h['_webacp/roots/remove'] = (p) => {
		if (state.lockRoots) throw fail(-32001, 'locked');
		state.roots = state.roots.filter((r) => r !== p.path);
		return { roots: state.roots };
	};
	// As channel.rs `read_file` (0.3.7+; parts and the secrets refusal from 0.9): the path inside a shared
	// folder or the app's own (-32602 otherwise), never a file that may hold passwords or keys (-32001, by its
	// path inside that folder), whole (`preview`: at most 2 MB, else 16 MB; -32602 beyond) or, from 0.9, a
	// part (`offset`; `length` at most 1 MiB, 0: only size, type and time). Before 0.9 `offset` is unknown: a
	// whole read.
	h['_webacp/file/read'] = (p) => {
		state.fileReads.push(p);
		if (!since('0.3.7')) throw missing('_webacp/file/read');
		const path = typeof p?.path === 'string' ? p.path.trim() : '';
		if (!path) throw fail(-32602, '`path` is empty');
		// What the app wrote in its own folder (`workspace/setup` files, `workspace/write`) reads back.
		const own = state.workspace && path.startsWith(`${state.workspace}/`) ? state.written.find((w) => `${state.workspace}/${w.path}` === path) : undefined;
		const file = state.files.get(path) ?? (own ? { mime: /\.json$/.test(path) ? 'application/json' : 'text/markdown', text: own.content } : undefined);
		if (!file) throw fail(-32602, `${path}: no such file`);
		const root = [...state.roots, ...(state.workspace ? [state.workspace] : [])].filter((r) => path.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0];
		if (!root) throw fail(-32602, `${path} is not inside a folder this computer shares`);
		if (since('0.9.0') && holdsSecrets(path.slice(root.length + 1))) throw fail(-32001, `${path} may hold passwords or keys: webacp does not send it to pages`);
		if (file.folder) throw fail(-32602, `${path} is not a file`);
		const bytes: Uint8Array = file.bytes ?? (typeof file.text === 'string' ? new TextEncoder().encode(file.text) : Buffer.from(String(file.base64 ?? ''), 'base64'));
		const mime = String(file.mime ?? 'application/octet-stream');
		const out: Record<string, unknown> = { path, name: file.name ?? path.split('/').pop(), mime, size: bytes.length, ...(since('0.9.0') ? { modified: file.modified ?? 1796911442607 } : {}) };
		if (since('0.9.0') && p.offset !== undefined) {
			if (!Number.isInteger(p.offset) || p.offset < 0) throw fail(-32602, '`offset` is not a whole number');
			if (p.length !== undefined && p.length !== null && (!Number.isInteger(p.length) || p.length < 0)) throw fail(-32602, '`length` is not a whole number');
			const length = Math.min(p.length ?? 1 << 20, 1 << 20, Math.max(0, bytes.length - p.offset));
			return { ...out, offset: p.offset, base64: Buffer.from(bytes.subarray(p.offset, p.offset + length)).toString('base64') };
		}
		const limit = p.preview ? 2_000_000 : 16_000_000;
		if (bytes.length > limit) throw fail(-32602, `${path} is ${Math.floor(bytes.length / 1_000_000)} MB; up to ${limit / 1_000_000} MB here`);
		return mime.startsWith('text/') || mime === 'application/json' ? { ...out, text: new TextDecoder().decode(bytes) } : { ...out, base64: Buffer.from(bytes).toString('base64') };
	};
	// Speech (§3.8): on the device before 0.7; from 0.7 `speak` answers -32002 and `warm` {warming: false}.
	h['_webacp/speak'] = (p) => {
		if (since('0.7.0')) throw fail(-32002, 'This computer no longer reads aloud: the page does');
		if (!deviceSpeech()) throw fail(-32002, 'This computer has no text-to-speech (see `[speech]` in config.toml)');
		state.speaks.push(p.text);
		return { mimeType: 'audio/wav', data: 'UklGRiQAAABXQVZF', engine: 'say' };
	};
	h['_webacp/speech/warm'] = () => (state.warms++, { warming: !since('0.7.0') });
	// 0.10+: a stream read aloud: two pieces of 16-bit PCM (24 kHz; the first carries its sentence), then done.
	h['_webacp/speech/say'] = (p, conn) => {
		if (!since('0.10.0')) throw missing('_webacp/speech/say');
		const installed = o.speech === false ? [] : (o.languages ?? ['en']);
		if (p?.lang && !installed.includes(String(p.lang).slice(0, 2))) throw fail(-32002, `speech for "${p.lang}" is not installed on this computer`);
		state.says.push(p);
		const stream = p?.stream;
		const piece = (seq: number) => Buffer.from(new Int16Array(2400).map((_, i) => Math.round(8000 * Math.sin((i * (seq + 1)) / 5))).buffer).toString('base64');
		setTimeout(async () => {
			if (o.sayFails) return void (await conn.emit({ jsonrpc: '2.0', method: '_webacp/speech/error', params: { stream, message: 'the voice model failed' } }));
			// Out of order on purpose: the page puts them in place by `seq`.
			await conn.emit({ jsonrpc: '2.0', method: '_webacp/speech/audio', params: { stream, seq: 1, rate: 24000, mimeType: 'audio/pcm;encoding=s16le', data: piece(1) } });
			await conn.emit({ jsonrpc: '2.0', method: '_webacp/speech/audio', params: { stream, seq: 0, rate: 24000, mimeType: 'audio/pcm;encoding=s16le', data: piece(0), text: p.text } });
			await conn.emit({ jsonrpc: '2.0', method: '_webacp/speech/done', params: { stream, stopped: false } });
		}, 5);
		return { stream, lang: installed[0], voice: 'pocket-en:alba', rate: 24000 };
	};
	// A voice call (webacp docs/notes/voice-call.md): a session of this channel's, then blocks for its next turn.
	h['_webacp/voice/call'] = (p, conn) => {
		if (!o.calls) throw missing('_webacp/voice/call');
		if (!conn.sessionIds.includes(p?.sessionId)) throw fail(-32602, `No session ${JSON.stringify(p?.sessionId)} on this channel`);
		state.voiceCalls.push({ method: 'call', params: p });
		return { rate: 16000, encoding: 's16le' };
	};
	h['_webacp/voice/next'] = (p) => {
		if (!o.calls) throw missing('_webacp/voice/next');
		state.voiceCalls.push({ method: 'next', params: p });
		return {};
	};
	// The built-in goal loop (0.3 to 0.7, §3.11): deleted in 0.8 (unknown methods answer -32601).
	h['_webacp/goals'] = () => (state.goalCalls++, since('0.8.0') ? Promise.reject(missing('_webacp/goals')) : { goals: state.goals });
	h['_webacp/proposals'] = () => (state.goalCalls++, since('0.8.0') ? Promise.reject(missing('_webacp/proposals')) : { proposals: state.proposals });
	h['_webacp/proposals/answer'] = (p) => {
		state.goalCalls++;
		if (since('0.8.0')) throw missing('_webacp/proposals/answer');
		state.answers.push(p);
		return { file: p.file, status: p.answer };
	};
	// The app's own rules and files (0.3.13+), and writing one of its files (0.8+), §3.11.
	const appPath = (v: unknown) => typeof v === 'string' && v.length > 0 && !v.startsWith('/') && !v.split('/').some((s) => s === '..' || s.startsWith('.'));
	// As workspace/app.rs `apply`: everything is checked before anything is written (-32602, nothing
	// kept); `rules` and `upkeep` replace what was kept, whole (left out: cleared); a file is written
	// only where there is none. Kept per app folder.
	const plain = (v: unknown) => typeof v === 'string' && v.length <= 300 && !/[\\:\0]/.test(v) && v.split('/').every((s) => s !== '' && !s.startsWith('.') && !/[. ]$/.test(s));
	const topFolder = (v: unknown) => plain(v) && !String(v).includes('/') && !['data', 'files', 'migrations'].includes(String(v).toLowerCase());
	const strings = (v: unknown) => v === undefined || (Array.isArray(v) && v.every((x) => typeof x === 'string'));
	h['_webacp/workspace/setup'] = (p) => {
		if (!since('0.3.13')) throw missing('_webacp/workspace/setup');
		const params = p ?? {};
		const upkeep = params.upkeep ?? {};
		const files = params.files ?? [];
		const shaped =
			typeof params === 'object' &&
			!Array.isArray(params) &&
			(params.rules === undefined || typeof params.rules === 'string') &&
			typeof upkeep === 'object' &&
			!Array.isArray(upkeep) &&
			(upkeep.prompt === undefined || typeof upkeep.prompt === 'string') &&
			strings(upkeep.writable) &&
			strings(upkeep.readOnly) &&
			Array.isArray(files) &&
			files.every((f: any) => typeof f?.path === 'string' && typeof f?.content === 'string');
		if (!shaped) throw fail(-32602, 'invalid params');
		const kept = { rules: (params.rules ?? '') as string, upkeep: { prompt: (upkeep.prompt ?? '') as string, writable: (upkeep.writable ?? []) as string[], readOnly: (upkeep.readOnly ?? []) as string[] } };
		if (Array.from(kept.rules).length > 16_000) throw fail(-32602, '`rules`: at most 16000 characters');
		if (Array.from(kept.upkeep.prompt).length > 8000) throw fail(-32602, '`upkeep.prompt`: at most 8000 characters');
		if (kept.upkeep.writable.length > 8 || kept.upkeep.readOnly.length > 32 || files.length > 64) throw fail(-32602, 'at most 8 writable folders, 32 read-only files and 64 files');
		if (!kept.upkeep.writable.every(topFolder) || !kept.upkeep.readOnly.every(plain)) throw fail(-32602, 'not a path inside the app folder');
		if (files.some((f: any) => !plain(f.path) || new TextEncoder().encode(f.content).length > 200_000)) throw fail(-32602, 'a file is not inside the app folder, or over 200 KB');
		state.setups.push(p);
		const written: string[] = [];
		for (const f of files) {
			if (state.written.some((w) => w.path === f.path)) continue;
			state.written = [...state.written, { path: f.path, content: f.content }];
			written.push(f.path);
		}
		state.appSetup.set(appFolder(), kept);
		return { path: appFolder(), created: false, files: written };
	};
	h['_webacp/workspace/files'] = () => {
		if (!since('0.3.13')) throw missing('_webacp/workspace/files');
		return { path: state.workspace ?? '/home/u/webacp-apps/genui.test', entries: state.written.map((w) => ({ name: w.path.split('/').pop(), path: `${state.workspace}/${w.path}`, folder: false, size: w.content.length, modified: Date.now() })), truncated: false };
	};
	h['_webacp/workspace/write'] = (p) => {
		if (!since('0.8.0')) throw missing('_webacp/workspace/write');
		if (!appPath(p?.path) || /^(?:data|files|migrations)(?:\/|$)/.test(p.path)) throw fail(-32602, 'not a path the app may write');
		if (typeof p.content !== 'string' || p.content.length > 200 * 1024) throw fail(-32602, '`content` is a text of at most 200 KB');
		state.written = [...state.written.filter((w) => w.path !== p.path), { path: p.path, content: p.content }];
		return { path: p.path, bytes: new TextEncoder().encode(p.content).length };
	};
	h['_webacp/update'] = () => ({ updated: false });
	device04(world, state);
	if (o.tasks || o.push) deviceTasks(world, state, o);

	h['session/prompt'] = async (p, conn, message) => {
		if (!conn.run) throw fail(-32002, 'No agent is running');
		if (state.noAgentOnce) {
			state.noAgentOnce = false;
			conn.run = false;
			throw fail(-32002, 'No agent is running');
		}
		const texts = promptText(p);
		const update = beginPrompt(state, conn, p, cancelled, delay);
		const say = (text: string) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
		let stopReason = 'end_turn';
		// A UI event: answered by `state.onEvent`'s commands when a test set them.
		const script = state.onEvent && /<genui-event>/.test(texts.join('\n')) ? state.onEvent : texts.join('\n');
		const lines = script.split('\n').filter((l) => l.startsWith('!'));
		for (const line of lines) {
			const [cmd, ...rest] = line.slice(1).split(' ');
			const arg = rest.join(' ');
			if (cmd === 'say') {
				// "\\n" in the line is a line break (a reply in Markdown, on one "!" line).
				for (const part of arg.replace(/\\n/g, '\n').match(/[\s\S]{1,12}/g) ?? []) await say(part);
			} else if (cmd === 'think') await update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: arg } });
			else if (cmd === 'tool' || cmd === 'cancel-tool') {
				const [name, ...json] = arg.split(' ');
				const args = json.length ? JSON.parse(json.join(' ')) : {};
				const id = `t${Math.random().toString(36).slice(2, 8)}`;
				await update({ sessionUpdate: 'tool_call', toolCallId: id, title: `mcp__webacp__${name}`, kind: 'other', status: 'pending', rawInput: args });
				const permission = await conn.request('session/request_permission', {
					sessionId: p.sessionId,
					toolCall: { toolCallId: id, title: `mcp__webacp__${name}`, kind: 'other', rawInput: args },
					options: [
						{ optionId: 'allow', name: 'Allow', kind: 'allow_once' },
						{ optionId: 'always', name: 'Always', kind: 'allow_always' },
						{ optionId: 'reject', name: 'Reject', kind: 'reject_once' },
					],
				});
				state.permissionAnswers.push(permission.result ?? permission.error);
				const callId = `webacp:${++conn.next}`;
				const call = conn.request('_webacp/tools/call', { name, arguments: args }, callId);
				if (cmd === 'cancel-tool') setTimeout(() => (call.cancel ? call.cancel() : void conn.notify('_webacp/tools/cancel', { id: callId })), 40);
				const r = await call;
				state.toolResults.push(r.result ?? { error: r.error });
				await update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: r.error || r.result?.isError ? 'failed' : 'completed' });
			} else if (cmd === 'claude') {
				// As Claude Code reports a page tool call (see claudeTool).
				const [name, ...json] = arg.split(' ');
				const r = await claudeTool(conn, p.sessionId, update, name!, json.length ? JSON.parse(json.join(' ')) : {});
				state.toolResults.push(r.result ?? { error: r.error });
			} else if (cmd === 'permission' || cmd === 'expire') {
				const answer = conn.request('session/request_permission', {
					sessionId: p.sessionId,
					toolCall: { toolCallId: 'w1', title: 'Write notes.md', kind: arg || 'edit', rawInput: { file_path: 'notes.md' } },
					options: writeOptions(),
				});
				if (cmd === 'expire') {
					await Bun.sleep(30);
					await conn.expire(answer.id ?? 1000 + conn.next);
					state.permissionAnswers.push({ outcome: { outcome: 'cancelled' }, by: 'device' });
				} else state.permissionAnswers.push((await answer).result);
			} else if (cmd === 'plan') {
				await update({ sessionUpdate: 'plan', entries: [{ content: 'Read', status: 'completed', priority: 'high' }, { content: 'Write', status: 'pending' }] });
				await update({ sessionUpdate: 'plan', entries: [{ content: 'Read', status: 'completed' }, { content: 'Write', status: 'in_progress' }] });
			} else if (cmd === 'diff') {
				await update({ sessionUpdate: 'tool_call', toolCallId: 'd1', title: 'Edit app.ts', kind: 'edit', status: 'in_progress', content: [{ type: 'diff', path: '/p/app.ts', oldText: 'a', newText: 'b' }, { type: 'terminal', terminalId: 'term1' }, { type: 'content', content: { type: 'text', text: 'done' } }, { type: 'bogus' }] });
				await update({ sessionUpdate: 'tool_call_update', toolCallId: 'd1', status: 'completed' });
			} else if (cmd === 'image') await update({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' } });
			else if (cmd === 'mode') await update({ sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' });
			else if (cmd === 'update') await update(JSON.parse(arg));
			else if (cmd === 'config') {
				state.options = state.options.map((x) => (x.id === 'effort' ? { ...x, currentValue: 'high' } : x));
				await update({ sessionUpdate: 'config_option_update', configOptions: state.options });
			} else if (cmd === 'transcript') {
				// The device's transcript (0.1.4 to 0.6); a 0.7+ device never sends one (§3.8).
				if (deviceSpeech()) await conn.emit({ jsonrpc: '2.0', method: '_webacp/voice/transcript', params: { text: arg, language: 'en', segments: [{ start: 0, end: 1, speaker: 0, text: arg, main: true }] } });
			}
			else if (cmd === 'slow') {
				const end = Date.now() + 3000;
				while (!cancelled.has(conn) && Date.now() < end) await Bun.sleep(5);
				if (cancelled.has(conn)) stopReason = 'cancelled';
			} else if (cmd === 'wait') {
				await Bun.sleep(Number(arg) || 100);
			} else if (cmd === 'drop') {
				conn.dropped();
				await Bun.sleep(20);
			} else if (cmd === 'exit') {
				conn.run = false;
				await conn.emit({ jsonrpc: '2.0', method: '_webacp/agent_exited', params: { agent: 'claude', code: 1, stderr: ['boom', 'last line'] } });
				return DEFER; // no answer: the agent is gone
			} else if (cmd === 'stop') stopReason = arg || 'max_tokens';
			else if (cmd === 'fail') {
				// The agent answers the prompt with an error (§3.4; with the patch, `turn_ended.error` for the others).
				await conn.emit({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: arg || 'The agent failed' } });
				return DEFER;
			}
		}
		if (!lines.length) await say(/<genui-event>/.test(texts.join('\n')) ? 'Got the event.' : `You said: ${texts.at(-1) ?? ''}`);
		await conn.emit({ jsonrpc: '2.0', id: message.id, result: { stopReason } });
		return DEFER;
	};
	return state;
}


// ---- one agent, several pages (§3.13, the unreleased `terminals` patch), accounts (§2.8, WebACP 0.4+) --------------------------------
//
// As webacp-cli does it (run.rs `Live`, channel.rs): a run belongs to the app, not to a
// connection; every page of the app may attach; the agent's messages go to every page (each
// encrypted for itself), answers only to the page that asked; one turn at a time, the queue on
// the device; the first answer to an agent request counts; page tools run on the page whose
// prompt is being worked on (a tool marked "x-webacp-person" goes to every page), the others
// hear `_webacp/tools/called`. A page that attaches gets the record's line count and, right
// after the answer, what the record does not hold yet (the latest unrecorded updates, the
// unwritten merged chunk, open requests).

export interface FakeAccount {
	first: number;
	trialEnds: number;
	/** null: the relay asks for no membership (no product), else whether sub3 says member. */
	member: boolean | null;
	/** Unix ms, when a membership ends. */
	memberEnds?: number | null;
	devices: { id: string; pub: string; name: string; since: number }[];
	revoked: Set<string>;
	before: number;
	upgrade: string;
}

/** A browser key the owner let in (the device's grants.json). */
export interface FakeGrant {
	key: string;
	origin: string;
	owner: string;
	issued: number;
	expires: number;
	label: string;
	firstUsed: number;
	lastUsed: number;
	/** Program keys only (grants.json `kind`; an entry without one is a browser's grant). */
	kind?: 'program';
	name?: string;
}

const UNRECORDED = ['available_commands_update', 'usage_update', 'session_info_update'];

/** A queued prompt's blocks as the device shows them: no picture or sound bytes, long file texts cut. */
function preview(prompt: unknown): unknown[] {
	return (Array.isArray(prompt) ? prompt : []).map((b: any) => {
		if (!b || typeof b !== 'object') return b;
		const out = { ...b };
		if (typeof out.data === 'string') {
			out.bytes = Math.floor((out.data.length * 3) / 4);
			delete out.data;
		}
		if (typeof out.resource?.text === 'string' && out.resource.text.length > 2000) out.resource = { ...out.resource, text: out.resource.text.slice(0, 2000), truncated: true };
		return out;
	});
}

export class FakeRun {
	static next = 0;
	id = ++FakeRun.next;
	terminals: Conn[] = [];
	nextTerminal = 0;
	init: any = null;
	setup = new Map<string, any>();
	turn: { n: number; conn: Conn; id: unknown; session?: string; from: any; queued?: string } | null = null;
	nextTurn = 0;
	queue: { id: string; conn: Conn; from: any; at: number; message: any }[] = [];
	nextItem = 0;
	open = new Map<string, { message: any; resolve(answer: any): void }>();
	answered = new Set<string>();
	nextRequest = 5000;
	latest = new Map<string, any>();
	buffer: any[] = [];
	parkedSince = 0;
	ended = false;
	started = Date.now();
	/** An end-to-end encrypted page has been on it: an unencrypted one cannot attach (-32004). */
	encrypted = false;
	/** The device refuses every attach to it with -32004, as one whose owner allows pages in the clear does for a
	 * page that came in the clear (a page of this repository always encrypts: tests set it to see the page cope). */
	refusesAttach = false;
	/** Sessions being loaded into the agent (`session/load`): attaching waits (-32001 "being loaded"). */
	loading = new Set<string>();
	constructor(
		public world: World,
		public deviceId: string,
		public owner: string,
		public app: string,
		public agent: string,
		public sessions: string[],
	) {}

	get recorder() {
		return this.world.recorderFor(this.deviceId);
	}
	who(c: Conn) {
		return { terminal: c.terminal, label: c.label };
	}
	list() {
		return this.terminals.map((t) => this.who(t));
	}
	summary() {
		return { run: this.id, agent: this.agent, sessions: [...this.sessions], seconds: Math.round((Date.now() - this.started) / 1000) };
	}
	sendAll(message: any) {
		if (!this.terminals.length) return void this.buffer.push(message);
		for (const t of this.terminals) void t.send(message);
	}
	sendEach(message: (to: Conn | null) => any) {
		if (!this.terminals.length) return void this.buffer.push(message(null));
		for (const t of this.terminals) void t.send(message(t));
	}
	sendOthers(except: Conn, message: any) {
		for (const t of this.terminals) if (t !== except) void t.send(message);
	}

	/** A message from the agent: recorded, then to every page (an answer: to the page that asked). */
	emit(message: any) {
		if (this.ended) return Promise.resolve();
		this.recorder?.agentSaid(message);
		if (message?.method === undefined && message?.id !== undefined) {
			const turn = this.turn;
			if (turn && turn.id === message.id) {
				if (turn.conn.attached) void turn.conn.send(message);
				else if (!this.terminals.length) this.buffer.push(message);
				this.endTurn(message);
			}
			return Promise.resolve();
		}
		if (message?.method === 'session/update') {
			const kind = message.params?.update?.sessionUpdate;
			if (UNRECORDED.includes(kind)) this.latest.set(`${message.params.sessionId}|${kind}`, message);
		}
		this.sendAll(message);
		if (message?.method === '_webacp/agent_exited') this.end('The agent exited');
		return Promise.resolve();
	}

	join(conn: Conn) {
		if (this.terminals.length >= 8) throw { code: -32001, message: '8 pages are on this agent already' };
		const others = this.terminals.length > 0;
		conn.live = this;
		conn.attached = true;
		conn.terminal = ++this.nextTerminal;
		conn.run = true;
		conn.agent = this.agent;
		conn.sessionIds = this.sessions;
		if (conn.e2e) this.encrypted = true;
		this.terminals.push(conn);
		this.parkedSince = 0;
		if (others) this.sendOthers(conn, { jsonrpc: '2.0', method: '_webacp/terminals', params: { terminals: this.list() } });
	}

	/** The device lets go of a page that fell too far behind (64 MB not sent): `_webacp/detached`, then
	 * that connection has no agent and may attach again (§3.13). */
	detach(conn: Conn, reason = 'This page fell too far behind the agent; attach again') {
		if (!this.terminals.includes(conn)) return;
		this.leave(conn, false);
		void conn.notify('_webacp/detached', { reason });
	}

	/** A page leaves (`stop`: and ends the agent when it is the last). Whether the agent ends. */
	leave(conn: Conn, stop: boolean): boolean {
		const at = this.terminals.indexOf(conn);
		if (at < 0) return false;
		this.terminals.splice(at, 1);
		conn.attached = false;
		conn.run = false;
		conn.sessionIds = [];
		// Its page tool calls fail (not done again elsewhere).
		for (const [id, resolve] of conn.pending) if (String(id).startsWith('webacp:')) resolve({ jsonrpc: '2.0', id, error: { code: -32603, message: 'the page left' } });
		if (stop && !this.terminals.length) {
			for (const q of this.queue.filter((q) => q.conn === conn)) void conn.send({ jsonrpc: '2.0', id: q.message.id, error: { code: -32002, message: 'The agent was stopped' } });
			this.end('stopped by the page');
			return true;
		}
		if (!this.terminals.length) {
			// The device keeps it for a resume or an attach (a world without `park`: it ends, as an agent past its time).
			if (this.sessions.length && this.world.options.park) this.parkedSince = Date.now();
			else this.end('no page is left');
			return false;
		}
		this.sendAll({ jsonrpc: '2.0', method: '_webacp/terminals', params: { terminals: this.list() } });
		return false;
	}

	end(reason: string) {
		if (this.ended) return;
		this.ended = true;
		for (const q of this.queue) if (q.conn.attached) void q.conn.send({ jsonrpc: '2.0', id: q.message.id, error: { code: -32002, message: `The prompt did not run: ${reason}` } });
		this.queue = [];
		for (const t of this.terminals) {
			t.attached = false;
			t.run = false;
			t.sessionIds = [];
		}
		this.terminals = [];
	}

	item(q: (typeof this.queue)[number], to: Conn | null) {
		const mine = q.conn === to;
		return { id: q.id, from: q.from, mine, at: q.at, sessionId: q.message.params?.sessionId, prompt: preview(q.message.params?.prompt), ...(mine ? { request: q.message.id } : {}) };
	}
	queueChanged() {
		this.sendEach((to) => ({ jsonrpc: '2.0', method: '_webacp/queue', params: { items: this.queue.map((q) => this.item(q, to)) } }));
	}

	prompt(conn: Conn, message: any) {
		if (!this.turn) return this.startTurn(conn, message);
		if (this.queue.length >= 16) {
			void conn.send({ jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'The agent is busy and its queue is full (16 prompts or 16 MB at most): wait for this turn, or cancel it' } });
			return;
		}
		this.queue.push({ id: `q${++this.nextItem}`, conn, from: this.who(conn), at: Date.now(), message });
		this.queueChanged();
	}

	startTurn(conn: Conn, message: any, queued?: string) {
		const n = ++this.nextTurn;
		const session = message.params?.sessionId;
		this.recorder?.pageSaid(message);
		const toAgent = this.world.toAgent(message, conn);
		this.turn = { n, conn, id: message.id, session, from: this.who(conn), ...(queued ? { queued } : {}) };
		// A page alone with its own prompt hears nothing new (§3.13).
		if (queued !== undefined || this.terminals.some((t) => t !== conn)) {
			const params = { turn: n, sessionId: session, from: this.who(conn), prompt: message.params?.prompt ?? [], ...(queued ? { queued } : {}) };
			this.sendEach((to) => ({ jsonrpc: '2.0', method: '_webacp/turn_started', params: { ...params, mine: to === conn } }));
		}
		this.world.changed(session, 'prompt');
		const handler = this.world.handlers['session/prompt']!;
		void (async () => {
			try {
				const result = await handler(toAgent.params, conn, toAgent);
				if (result !== DEFER) await this.emit({ jsonrpc: '2.0', id: message.id, result });
			} catch (error: any) {
				await this.emit({ jsonrpc: '2.0', id: message.id, error: { code: error?.code ?? -32603, message: error?.message ?? String(error) } });
			}
		})();
	}

	endTurn(message: any) {
		const turn = this.turn;
		if (!turn) return;
		this.turn = null;
		if (turn.queued !== undefined || this.terminals.some((t) => t !== turn.conn)) {
			const params = { turn: turn.n, sessionId: turn.session, from: turn.from, ...(message.result ? { stopReason: message.result.stopReason } : { error: message.error ?? null }), ...(turn.queued ? { queued: turn.queued } : {}) };
			this.sendEach((to) => ({ jsonrpc: '2.0', method: '_webacp/turn_ended', params: { ...params, mine: to === turn.conn } }));
		}
		this.world.changed(turn.session, 'turn');
		const next = this.queue.shift();
		if (next) {
			this.startTurn(next.conn, next.message, next.id);
			this.queueChanged();
		}
	}

	queueRemove(id: string) {
		const at = this.queue.findIndex((q) => q.id === id);
		if (at < 0) throw { code: -32602, message: `No prompt ${JSON.stringify(id)} is waiting` };
		const [q] = this.queue.splice(at, 1);
		if (q!.conn.attached) void q!.conn.send({ jsonrpc: '2.0', id: q!.message.id, result: { stopReason: 'cancelled', _meta: { webacp: { removed: true } } } });
		this.queueChanged();
		return { removed: true };
	}

	queueSendNow(id: string) {
		const at = this.queue.findIndex((q) => q.id === id);
		if (at < 0) throw { code: -32602, message: `No prompt ${JSON.stringify(id)} is waiting` };
		this.queue.unshift(...this.queue.splice(at, 1));
		const turn = this.turn;
		if (turn) {
			this.world.notified?.({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: turn.session } }, turn.conn);
			// The device answers the turn's open permission requests itself.
			for (const [key, o] of [...this.open]) {
				if (o.message.method !== 'session/request_permission' || o.message.params?.sessionId !== turn.session) continue;
				this.open.delete(key);
				this.answered.add(key);
				o.resolve({ jsonrpc: '2.0', id: o.message.id, result: { outcome: { outcome: 'cancelled' } } });
				this.sendAll({ jsonrpc: '2.0', method: '_webacp/answered', params: { id: o.message.id, from: null, result: { outcome: { outcome: 'cancelled' } } } });
			}
		}
		this.queueChanged();
		return { next: true };
	}

	/** `session/cancel` from any page: the page whose turn it is (a cancel naming an ended turn: dropped). */
	cancel(message: any): Conn | null {
		const named = message.params?._meta?.webacp?.turn;
		if (named !== undefined && this.turn?.n !== named) return null;
		if (message.params?._meta) delete message.params._meta;
		return this.turn?.conn ?? null;
	}

	/** An agent request: to every page; the first answer counts. A page tool call: see `callTool`. */
	request(conn: Conn, method: string, params: any, id?: string | number): Promise<any> & { id?: string | number; cancel?: () => void } {
		if (method === '_webacp/tools/call') return this.callTool(conn, params, id);
		const rid = id ?? this.nextRequest++;
		const message = { jsonrpc: '2.0', id: rid, method, params };
		const p = new Promise<any>((resolve) => this.open.set(String(rid), { message, resolve })) as Promise<any> & { id?: string | number };
		p.id = rid;
		this.recorder?.agentSaid(message);
		this.sendAll(message);
		return p;
	}

	answer(conn: Conn, message: any) {
		const key = String(message.id);
		const o = this.open.get(key);
		if (!o) return; // late: dropped, no error
		this.open.delete(key);
		this.answered.add(key);
		o.resolve(message);
		if (this.terminals.length > 1) this.sendOthers(conn, { jsonrpc: '2.0', method: '_webacp/answered', params: { id: message.id, from: this.who(conn), ...(message.result !== undefined ? { result: message.result } : { error: message.error }) } });
	}

	expire(id: string | number) {
		const key = String(id);
		if (!this.open.delete(key)) return Promise.resolve();
		this.answered.add(key);
		this.sendAll({ jsonrpc: '2.0', method: '_webacp/permission_expired', params: { id } });
		return Promise.resolve();
	}

	callTool(_conn: Conn, params: any, explicit?: string | number): Promise<any> & { cancel?: () => void } {
		const name = params?.name;
		const offers = (t: Conn) => !t.tools || t.tools.some((x: any) => x?.name === name);
		const person = this.terminals.some((t) => t.tools?.some((x: any) => x?.name === name && x?.inputSchema?.['x-webacp-person'] === true));
		const driver = this.turn?.conn.attached && offers(this.turn.conn) ? this.turn.conn : this.terminals.find(offers);
		const targets = person ? this.terminals.filter(offers) : driver ? [driver] : [];
		const asked: { t: Conn; id: string | number }[] = [];
		let settle: (m: any) => void = () => {};
		const p = new Promise<any>((resolve) => (settle = resolve)) as Promise<any> & { cancel?: () => void };
		if (!targets.length) {
			settle({ error: { code: -32603, message: `no page on this agent offers \`${name}\`` } });
			return p;
		}
		let done = false;
		const finish = (winner: Conn | null, answer: any) => {
			if (done) return;
			done = true;
			for (const a of asked) {
				if (a.t === winner) continue;
				a.t.pending.delete(a.id);
				void a.t.notify('_webacp/tools/cancel', { id: a.id });
			}
			if (winner && answer.result !== undefined) {
				for (const t of this.terminals) if (t !== winner) void t.notify('_webacp/tools/called', { name, arguments: params?.arguments, result: answer.result, from: this.who(winner) });
			}
			settle(answer);
		};
		for (const t of targets) {
			const id = targets.length === 1 && explicit !== undefined ? explicit : `webacp:${++t.next}`;
			asked.push({ t, id });
			t.pending.set(id, (m: any) => finish(t, m));
			void t.send({ jsonrpc: '2.0', id, method: '_webacp/tools/call', params });
		}
		p.cancel = () => finish(null, { error: { code: -32603, message: 'cancelled by the agent' } });
		return p;
	}

	/** The catch-up for a page that attaches: the answer, then what the record does not hold yet. */
	attachAnswer(conn: Conn, sessionId: string): { answer: any; after: any[] } {
		const recorder = this.recorder;
		const caught = recorder?.catchUp(sessionId);
		const after: any[] = [];
		for (const kind of UNRECORDED) {
			const m = this.latest.get(`${sessionId}|${kind}`);
			if (m) after.push(m);
		}
		if (caught?.tail) after.push(caught.tail);
		for (const o of this.open.values()) after.push(o.message);
		const turn = this.turn ? { turn: this.turn.n, sessionId: this.turn.session, from: this.turn.from, mine: false, ...(this.turn.queued ? { queued: this.turn.queued } : {}) } : null;
		return {
			answer: {
				run: this.summary(),
				initialize: this.init,
				session: this.setup.get(sessionId) ?? null,
				terminal: conn.terminal,
				terminals: this.list(),
				turn,
				queue: this.queue.map((q) => this.item(q, conn)),
				record: caught ? { sessionId, lines: caught.lines } : null,
				following: after.length,
			},
			after,
		};
	}
}

/** The device's door for an owner's page (account.rs `admit` + `check`): null when let in, else why not. */
export async function checkGrant(world: World, conn: Conn, params: any): Promise<string | null> {
	const owner = world.owners.get(conn.deviceId);
	if (!owner) return 'This computer has no owner: run `webacp login` on it';
	const revoked = world.deviceRevoked.get(conn.deviceId) ?? { keys: new Set<string>(), before: 0 };
	if (revoked.keys.has(conn.key)) return "This browser's permission was revoked: sign in again from a new browser key";
	const now = Date.now();
	// Program keys stay listed until revoked (an expired one shows as expired); they never let a browser in.
	const grants = (world.deviceGrants.get(conn.deviceId) ?? []).filter((g) => g.kind === 'program' || (g.expires > now && g.owner === owner));
	world.deviceGrants.set(conn.deviceId, grants);
	const origin = conn.app;
	const known = grants.find((g) => g.kind !== 'program' && g.key === conn.key && g.origin === origin && g.issued >= revoked.before);
	const label = typeof params.label === 'string' ? params.label.slice(0, 80) : '';
	if (params.grant) {
		const message = String(params.grant.message ?? '');
		const signature = String(params.grant.signature ?? '');
		const m = /^(.+) wants you to sign in with your Ethereum account:\n(0x[0-9a-fA-F]{40})\n\nSign in to (\S+) with sub3, and let the key it keeps in this browser act for you there until (\S+)\.\n\nURI: (\S+)\nVersion: 1\nChain ID: (\d+)\nNonce: (\S+)\nIssued At: (\S+)\nExpiration Time: (\S+)\nResources:\n- (\S+)\n- urn:sub3:key:ed25519:([A-Za-z0-9_-]{43})$/.exec(message);
		// (A use-labelled key message, `urn:sub3:key-use:…` as a third resource, never matches: never a browser grant.)
		if (!m) return 'The sign-in message is not one sub3 writes';
		const [, domain, address, site, until, uri, chain, , issuedAt, expiration, resource, key] = m;
		const base = world.sub3Issuer;
		if (domain !== new URL(base).host || uri !== `${base}/login` || Number(chain) !== world.sub3Chain) return `The sign-in is not from ${base}`;
		if (address!.toLowerCase() !== owner) return "The sign-in is not from this computer's owner";
		if (site !== origin || resource !== origin) return 'The sign-in is for another website';
		if (key !== conn.key) return "The sign-in does not let this browser's key act for you";
		const issued = Date.parse(issuedAt!);
		const expires = Date.parse(expiration!);
		if (until !== expiration || !(issued <= now + 300_000) || !(expires > now) || expires > issued + 30 * 86_400_000) return 'The sign-in has expired (or is not valid yet): sign in again';
		if (issued < revoked.before) return 'Sign-ins from before a revocation no longer count: sign in again';
		const ok = await verifyMessage({ address: address as `0x${string}`, message, signature: signature as `0x${string}` }).catch(() => false);
		if (!ok) return "The signature is not the owner's";
		const kept = grants.filter((g) => !(g.key === conn.key && g.origin === origin));
		const grant: FakeGrant = { key: conn.key, origin, owner, issued, expires, label, firstUsed: known?.firstUsed ?? now, lastUsed: now };
		world.deviceGrants.set(conn.deviceId, [...kept, grant]);
		conn.admitted = grant;
		return null;
	}
	if (!known) return "Sign in with sub3 to use this computer's agents";
	known.lastUsed = now;
	conn.admitted = known;
	return null;
}

type GrantOptions = { privateKey: `0x${string}`; origin: string; key: string; sub3: string; chainId: number; issued?: number; days?: number };

async function signedKey(o: GrantOptions, use?: string) {
	const account = privateKeyToAccount(o.privateKey);
	const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
	const issued = o.issued ?? Date.now();
	const until = iso(issued + (o.days ?? 30) * 86_400_000);
	const message = [
		`${new URL(o.sub3).host} wants you to sign in with your Ethereum account:`,
		account.address,
		'',
		use === undefined
			? `Sign in to ${o.origin} with sub3, and let the key it keeps in this browser act for you there until ${until}.`
			: `Sign in to ${o.origin} with sub3, and let its "${use}" key, which may be used outside this browser, act for you there until ${until}.`,
		'',
		`URI: ${o.sub3}/login`,
		'Version: 1',
		`Chain ID: ${o.chainId}`,
		`Nonce: ${Math.random().toString(36).slice(2, 12)}`,
		`Issued At: ${iso(issued)}`,
		`Expiration Time: ${until}`,
		'Resources:',
		`- ${o.origin}`,
		`- urn:sub3:key:ed25519:${o.key}`,
		...(use === undefined ? [] : [`- urn:sub3:key-use:${use}`]),
	].join('\n');
	return { address: account.address.toLowerCase(), message, signature: await account.signMessage({ message }), keyExpiresAt: Math.floor(Date.parse(until) / 1000) };
}

/** A test wallet signs the sub3 sign-in "with a key" (sub3 spec §2.8): the owner's permission for `key` at `origin`. */
export function signGrant(o: GrantOptions) {
	return signedKey(o);
}

/** sub3's general "key with a use label" sign-in (the program-keys contract §2): the owner lets the key
 * `key`, labelled `use` (WebACP program keys: "program"), act for them at `origin` for `days` days. */
export async function signKeyGrant(o: GrantOptions & { use: string }) {
	return { ...await signedKey(o, o.use), keyUse: o.use };
}

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?';
const KEY_MESSAGE = new RegExp(
	`^(\\S+) wants you to sign in with your Ethereum account:\\n(0x[0-9a-fA-F]{40})\\n\\nSign in to (\\S+) with sub3, and let its "(${LABEL})" key, which may be used outside this browser, act for you there until (\\S+)\\.\\n\\nURI: (\\S+)\\nVersion: 1\\nChain ID: (\\d+)\\nNonce: (\\S+)\\nIssued At: (\\S+)\\nExpiration Time: (\\S+)\\nResources:\\n- (\\S+)\\n- urn:sub3:key:ed25519:([A-Za-z0-9_-]{43})\\n- urn:sub3:key-use:(${LABEL})$`,
);

/** `_webacp/account/keys/add` as the contract's §3 has the device do it: every refusal, then the relay, grants.json, the notice. */
async function addProgramKey(world: World, conn: Conn, p: any): Promise<unknown> {
	const refuse = (message: string, code = -32001) => {
		throw { code, message };
	};
	const deviceId = conn.deviceId || world.device.id;
	if (conn.program || world.programKeyOf(deviceId, conn.key)) refuse('A program cannot make program keys');
	if (!conn.e2e) refuse('Making a program key needs an end-to-end encrypted channel');
	if (!world.pairs.has(`${conn.key}|${deviceId}`) && !conn.admitted) refuse('Only a paired page or one signed in as the owner can make program keys');
	const owner = world.owners.get(deviceId);
	if (!owner) refuse('This computer has no owner: run `webacp login` on it');
	if (typeof p?.name !== 'string' || typeof p?.grant?.message !== 'string' || typeof p?.grant?.signature !== 'string') refuse('Give `name` and `grant: {message, signature}`', -32602);
	const message: string = p.grant.message;
	const m = KEY_MESSAGE.exec(message);
	if (!m) refuse('The sign-in message is not a sub3 key message');
	const [, domain, address, site, use, until, uri, chain, nonce, issuedAt, expiration, resource, key, label] = m!;
	const rebuilt = [`${domain} wants you to sign in with your Ethereum account:`, address, '', `Sign in to ${site} with sub3, and let its "${use}" key, which may be used outside this browser, act for you there until ${until}.`, '', `URI: ${uri}`, 'Version: 1', `Chain ID: ${chain}`, `Nonce: ${nonce}`, `Issued At: ${issuedAt}`, `Expiration Time: ${expiration}`, 'Resources:', `- ${resource}`, `- urn:sub3:key:ed25519:${key}`, `- urn:sub3:key-use:${label}`].join('\n');
	if (rebuilt !== message || use !== label || until !== expiration) refuse('The sign-in message is not a sub3 key message');
	// A program key names this very computer (`program-<its device id>`): plain `program`, another computer's id, any other label: refused.
	if (label !== `program-${deviceId}`) refuse(`This key is for "${label}", not for a program on this computer`);
	const base = world.sub3Issuer;
	if (domain !== new URL(base).host || uri !== `${base}/login` || Number(chain) !== world.sub3Chain) refuse(`The sign-in is not from ${base}`);
	const ok = await verifyMessage({ address: address as `0x${string}`, message, signature: p.grant.signature as `0x${string}` }).catch(() => false);
	if (!ok || address!.toLowerCase() !== owner) refuse("The sign-in is not from this computer's owner");
	if (site !== conn.app || resource !== conn.app) refuse('The sign-in is for another website');
	const valid = await crypto.subtle.importKey('raw', unb64url(key!), { name: 'Ed25519' }, false, ['verify']).then(() => true, () => false);
	const revoked = world.deviceRevoked.get(deviceId) ?? { keys: new Set<string>(), before: 0 };
	const taken = [...world.pairs.keys()].some((k) => k.startsWith(`${key}|`)) || (world.deviceGrants.get(deviceId) ?? []).some((g) => g.key === key) || revoked.keys.has(key!);
	if (!valid || taken) refuse('That key cannot be used (not a key, or already known to this computer)');
	const now = Date.now();
	const issued = Date.parse(issuedAt!);
	const expires = Date.parse(expiration!);
	if (!(issued >= now - 10 * 60_000) || issued > now + 300_000) refuse('The sign-in is too old (or from the future): sign again');
	if (issued < revoked.before) refuse('Sign-ins from before a revocation no longer count');
	if (!(expires > now) || expires - issued > 366 * 86_400_000) refuse('A program key lasts at most 366 days');
	const live = (world.deviceGrants.get(deviceId) ?? []).filter((g) => g.kind === 'program' && g.origin === conn.app && g.expires > now);
	if (live.length >= 20) refuse('This app has 20 program keys on this computer already: revoke one first');
	const name = [...p.name].filter((c) => !/[\u0000-\u001f\u007f-\u009f]/.test(c)).join('').trim();
	if ([...name].length < 1 || [...name].length > 80) refuse('`name`: 1 to 80 characters', -32602);
	try {
		await world.registerProgram(deviceId, key!, name);
	} catch (error) {
		refuse(`The relay did not take the key: ${(error as Error).message}`);
	}
	const grant: FakeGrant = { key: key!, origin: conn.app, owner: owner!, issued, expires, label: '', firstUsed: 0, lastUsed: 0, kind: 'program', name };
	world.deviceGrants.set(deviceId, [...(world.deviceGrants.get(deviceId) ?? []), grant]);
	world.notices.push(`${conn.app} made a key for programs: ${name}`);
	return { key, name, origin: conn.app, issued, expires };
}

/** A sub3 session token as the relay reads it (unsigned here: the fake relay checks the claims only). */
export function fakeToken(o: { address: string; iss: string; aud: string; iat?: number; exp?: number }) {
	const part = (v: unknown) => b64url(enc.encode(JSON.stringify(v)));
	const iat = o.iat ?? Math.floor(Date.now() / 1000);
	return `${part({ alg: 'EdDSA', kid: 'fake' })}.${part({ sub: o.address.toLowerCase(), iss: o.iss, aud: o.aud, iat, exp: o.exp ?? iat + 7 * 86400 })}.${b64url(new Uint8Array(64))}`;
}

/** The methods of the unreleased `terminals` patch and of accounts (installed by chatAgent when `world.options.terminals` / `accounts`). */
/** Scheduled tasks and Web Push on the device (the unreleased `tasks-push` patch, webacp docs/notes/tasks-push.md):
 * `_webacp/tasks*`, `_webacp/tasks/changed`, `_webacp/push/*`, and `features` in `_webacp/info`. Nothing runs by
 * the clock here: a test starts and ends a run with `state.startTask` / `state.finishTask`. One app. */
function deviceTasks(world: World, state: ChatAgentState, o: { tasks?: boolean; push?: boolean }) {
	const h = world.handlers;
	const fail = (code: number, message: string) => ({ code, message });
	const missing = (method: string) => fail(-32601, `Unknown webacp method ${method}`);
	const info = h['_webacp/info']!;
	h['_webacp/info'] = (p, conn, m) => {
		const base: any = info(p, conn, m);
		return { ...base, features: [...(base.features ?? []), ...(o.tasks ? ['tasks'] : []), ...(o.push ? ['push'] : [])] };
	};
	const here = () => world.conns.filter((c) => !c.gone && (c.deviceId || world.device.id) === world.device.id);
	const tell = (params: unknown) => {
		for (const c of here()) void c.emit({ jsonrpc: '2.0', method: '_webacp/tasks/changed', params });
	};
	const next = (task: any, now = Date.now()): number | null => {
		if (!task.enabled) return null;
		const s = task.schedule;
		if (s.kind === 'once') return task.last ? null : s.at;
		if (s.kind === 'interval') return (task.last?.ended ?? task.created) + s.minutes * 60_000;
		const [hh, mm] = s.time.split(':').map(Number);
		for (let day = 0; day < 8; day++) {
			const at = new Date(now);
			at.setDate(at.getDate() + day);
			at.setHours(hh, mm, 0, 0);
			if (at.getTime() > now && (!s.days?.length || s.days.includes(at.getDay()))) return at.getTime();
		}
		return null;
	};
	const shown = ({ startedAt: _startedAt, ...task }: any) => ({ ...task, next: next(task) });
	const schedule = (s: any): string | null => {
		if (!s || typeof s !== 'object') return '`schedule` is an object';
		if (s.kind === 'daily') {
			if (typeof s.time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s.time)) return '`schedule.time`: HH:MM';
			if (s.days !== undefined && (!Array.isArray(s.days) || s.days.some((d: unknown) => !Number.isInteger(d) || (d as number) < 0 || (d as number) > 6) || new Set(s.days).size !== s.days.length)) return '`schedule.days`: 0 to 6, each once';
			return null;
		}
		if (s.kind === 'interval') return Number.isInteger(s.minutes) && s.minutes >= 15 && s.minutes <= 10_080 ? null : '`schedule.minutes`: 15 to 10080';
		if (s.kind === 'once') return typeof s.at === 'number' && s.at > Date.now() ? null : '`schedule.at`: a time in the future';
		return '`schedule.kind`: daily, interval or once';
	};
	const TASK_METHODS = ['_webacp/tasks', '_webacp/tasks/put', '_webacp/tasks/remove', '_webacp/tasks/run', '_webacp/tasks/seen'];
	if (o.tasks) {
		h['_webacp/tasks'] = (p) => {
			state.taskCalls.push({ method: '_webacp/tasks', params: p });
			return { tasks: [...state.tasks.values()].sort((a, b) => a.created - b.created).map(shown), limits: { tasks: 16, minInterval: 15 }, now: Date.now(), utcOffset: -new Date().getTimezoneOffset() };
		};
		h['_webacp/tasks/put'] = (p) => {
			state.taskCalls.push({ method: '_webacp/tasks/put', params: p });
			if (typeof p?.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(p.id)) throw fail(-32602, '`id`: lower-case letters, digits and "-"');
			if (typeof p.title !== 'string' || !p.title.trim() || Array.from(p.title).length > 80 || /[\r\n]/.test(p.title)) throw fail(-32602, '`title`: one line of at most 80 characters');
			if (typeof p.prompt !== 'string' || !p.prompt.trim() || Array.from(p.prompt).length > 8000) throw fail(-32602, '`prompt`: at most 8000 characters');
			const wrong = schedule(p.schedule);
			if (wrong) throw fail(-32602, wrong);
			if (p.enabled !== undefined && typeof p.enabled !== 'boolean') throw fail(-32602, '`enabled`: true or false');
			const known = state.tasks.get(p.id);
			if (!known && state.tasks.size >= 16) throw fail(-32001, 'This app already has 16 tasks');
			const task = { id: p.id, title: p.title, prompt: p.prompt, schedule: p.schedule, enabled: p.enabled !== false, ...(p.agent ? { agent: p.agent } : {}), created: known?.created ?? Date.now() + state.tasks.size, running: known?.running ?? false, last: known?.last ?? null };
			state.tasks.set(p.id, task);
			tell({ id: p.id, task: shown(task) });
			return { task: shown(task) };
		};
		h['_webacp/tasks/remove'] = (p) => {
			state.taskCalls.push({ method: '_webacp/tasks/remove', params: p });
			const removed = state.tasks.delete(String(p?.id));
			if (removed) tell({ id: p.id, removed: true });
			return { removed };
		};
		h['_webacp/tasks/run'] = (p) => {
			state.taskCalls.push({ method: '_webacp/tasks/run', params: p });
			const task = state.tasks.get(String(p?.id));
			if (!task) throw fail(-32602, 'No such task');
			if (task.running) throw fail(-32002, 'It is running already');
			state.startTask(task.id);
			return { started: true };
		};
		h['_webacp/tasks/seen'] = (p) => {
			state.taskCalls.push({ method: '_webacp/tasks/seen', params: p });
			for (const task of state.tasks.values()) if (task.last && (!Array.isArray(p?.ids) || p.ids.includes(task.id))) task.last.seen = true;
			return {};
		};
	} else
		for (const method of TASK_METHODS)
			h[method] = () => {
				throw missing(method);
			};
	state.startTask = (id) => {
		const task = state.tasks.get(id);
		if (!task) throw new Error(`no task ${id}`);
		task.running = true;
		task.startedAt = Date.now();
		tell({ id, task: shown(task) });
	};
	state.finishTask = (id, result = {}) => {
		const task = state.tasks.get(id);
		if (!task) throw new Error(`no task ${id}`);
		const at = task.startedAt ?? Date.now();
		delete task.startedAt;
		const sessionId = result.sessionId === undefined ? `task-${id}-${state.recorded.length + 1}` : result.sessionId;
		task.running = false;
		// A moment later than the start, and than an earlier run of the same task.
		const ended = Math.max(Date.now(), (task.last?.ended ?? 0) + 1, at + 1);
		task.last = { at, ended, status: result.status ?? 'done', sessionId, summary: result.summary ?? '', refused: result.refused ?? [], contained: result.contained ?? true, seen: false };
		// Recorded as a conversation of the app, marked with its task.
		if (sessionId) state.recorded.push({ sessionId, agent: task.agent ?? 'claude', cwd: state.workspace ?? '/home/u/webacp-apps/genui.test', title: task.title, started: at, updated: ended, file: `${sessionId}.jsonl`, task: id });
		tell({ id, task: shown(task) });
		// A push to each subscription whose browser has no channel open now.
		const connected = new Set(here().map((c) => c.key));
		for (const sub of state.pushSubs) {
			if (connected.has(sub.browser)) continue;
			state.pushed.push({ endpoint: sub.endpoint, payload: { v: 1, kind: 'task', origin: world.pageOrigin, device: world.device.id, deviceName: world.options.deviceName ?? 'test-mac', task: id, title: task.title, body: task.last.summary, status: task.last.status, sessionId, t: ended } });
		}
	};
	const b64 = (v: unknown, bytes: number) => typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v) && Buffer.from(v, 'base64url').length === bytes;
	if (o.push) {
		h['_webacp/push/subscribe'] = async (p, conn) => {
			state.taskCalls.push({ method: '_webacp/push/subscribe', params: p });
			let url: URL | null = null;
			try {
				url = new URL(String(p?.endpoint));
			} catch {
				// refused below
			}
			const hosts = ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];
			if (!url || url.protocol !== 'https:' || url.port || url.username || !hosts.some((host) => url!.hostname === host || url!.hostname.endsWith(`.${host}`))) throw fail(-32602, '`endpoint` is not a push service this computer sends to');
			if (!b64(p.keys?.p256dh, 65) || !b64(p.keys?.auth, 16)) throw fail(-32602, '`keys`: p256dh (65 bytes) and auth (16 bytes), base64url');
			if (!b64(p.vapid?.publicKey, 65) || !b64(p.vapid?.privateKey, 32)) throw fail(-32602, '`vapid`: publicKey (65 bytes) and privateKey (32 bytes), base64url');
			// The private key must be the public key's: sign with one, verify with the other, as the device checks.
			const raw = Buffer.from(p.vapid.publicKey, 'base64url');
			const jwk = { kty: 'EC', crv: 'P-256', d: p.vapid.privateKey, x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') };
			try {
				const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
				const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new Uint8Array([1]));
				const pub = await crypto.subtle.importKey('raw', raw, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
				if (!(await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, pub, signature, new Uint8Array([1])))) throw new Error('mismatch');
			} catch {
				throw fail(-32602, '`vapid.privateKey` does not match `vapid.publicKey`');
			}
			state.pushSubs = [...state.pushSubs.filter((s) => s.endpoint !== p.endpoint), { ...p, browser: conn.key }].slice(-8);
			return { subscribed: true };
		};
		h['_webacp/push/unsubscribe'] = (p) => {
			state.taskCalls.push({ method: '_webacp/push/unsubscribe', params: p });
			const before = state.pushSubs.length;
			state.pushSubs = state.pushSubs.filter((s) => s.endpoint !== p?.endpoint);
			return { removed: state.pushSubs.length < before };
		};
		h['_webacp/push/test'] = (p, conn) => {
			state.taskCalls.push({ method: '_webacp/push/test', params: p });
			const to = state.pushSubs.filter((s) => (p?.endpoint ? s.endpoint === p.endpoint : s.browser === conn.key));
			for (const sub of to) state.pushed.push({ endpoint: sub.endpoint, payload: { v: 1, kind: 'test', origin: world.pageOrigin, device: world.device.id, deviceName: world.options.deviceName ?? 'test-mac', t: Date.now() } });
			return { sent: to.length, failed: [] };
		};
	}
}

function device04(world: World, state: ChatAgentState) {
	const h = world.handlers;
	const fail = (code: number, message: string) => ({ code, message });
	const run04 = (conn: Conn) => (conn.live && conn.attached && !conn.live.ended ? conn.live : null);
	if (world.options.terminals) {
		const info = h['_webacp/info']!;
		h['_webacp/info'] = (p, conn, m) => {
			const base: any = info(p, conn, m);
			const live = run04(conn);
			return {
				...base,
				running: live ? live.summary() : null,
				parked: world.runs04.filter((r) => !r.ended && r.parkedSince && r.owner === conn.key && r.deviceId === conn.deviceId).map((r) => ({ ...r.summary(), parkedSeconds: Math.round((Date.now() - r.parkedSince) / 1000) })),
				limits: { ...base.limits, parkSeconds: 7200, maxParked: 8, terminals: 8, queued: 16 },
				features: ['terminals'],
			};
		};
		const register = h['_webacp/tools/register']!;
		h['_webacp/tools/register'] = (p, conn, m) => {
			conn.tools = Array.isArray(p?.tools) ? p.tools : [];
			return register(p, conn, m);
		};
		const initialize = h.initialize!;
		h.initialize = (p, conn, m) => {
			if (run04(conn)) throw fail(-32001, 'This channel already runs an agent: open a new connection for another one');
			const result: any = initialize(p, conn, m);
			const r = new FakeRun(world, conn.deviceId || world.device.id, conn.key, conn.app, conn.agent, []);
			r.init = result;
			world.runs04.push(r);
			const label = p?._meta?.webacp?.label;
			if (typeof label === 'string') conn.label = label.slice(0, 80);
			r.join(conn);
			return result;
		};
		for (const method of ['session/new', 'session/load']) {
			const base = h[method]!;
			h[method] = async (p, conn, m) => {
				const loading = method === 'session/load' ? run04(conn) : undefined;
				if (loading && typeof p?.sessionId === 'string') loading.loading.add(p.sessionId);
				try {
					const result: any = await base(p, conn, m);
					const live = run04(conn);
					const id = method === 'session/new' ? result?.sessionId : p?.sessionId;
					if (live && id) live.setup.set(id, result);
					return result;
				} finally {
					loading?.loading.delete(p?.sessionId);
				}
			};
		}
		h['_webacp/stop'] = (_p, conn) => {
			const live = run04(conn);
			state.stops++;
			if (!live) return { stopped: false };
			const ended = live.leave(conn, true);
			return ended ? { stopped: true } : { stopped: true, ended: false };
		};
		h['_webacp/resume'] = async (p, conn, message) => {
			if (run04(conn)) throw fail(-32001, 'This channel already runs an agent');
			const r = world.runs04.find((x) => !x.ended && x.parkedSince && x.owner === conn.key && x.deviceId === conn.deviceId && (p?.run === undefined || x.id === p.run));
			if (!r) throw fail(-32002, `Run ${p?.run} cannot be resumed (it ended, or belongs to another page)`);
			state.resumes.push(p);
			if (typeof p?.label === 'string') conn.label = p.label.slice(0, 80);
			r.join(conn);
			const buffered = r.buffer.splice(0);
			await conn.respond(message.id, { run: r.summary(), initialize: r.init, buffered: buffered.length, ...(r.queue.length ? { queue: r.queue.map((q) => r.item(q, conn)) } : {}) });
			for (const b of buffered) await conn.send(b);
			return DEFER;
		};
		h['_webacp/attach'] = async (p, conn, message) => {
			if (run04(conn)) throw fail(-32001, 'This channel already runs an agent');
			if (typeof p?.sessionId !== 'string') throw fail(-32602, '`sessionId` is required');
			const r = world.runs04.find((x) => !x.ended && x.deviceId === conn.deviceId && x.app === conn.app && x.sessions.includes(p.sessionId));
			if (!r) throw fail(-32002, 'No running agent holds that conversation');
			// Encryption does not step down: an end-to-end encrypted page has been on this agent (§2.5).
			if ((r.encrypted && !conn.e2e) || r.refusesAttach) throw fail(-32004, 'An end-to-end encrypted page is on this agent: attach over an encrypted connection');
			if (r.loading.has(p.sessionId)) throw fail(-32001, 'That conversation is being loaded into the agent; attach again in a moment');
			if (typeof p.label === 'string') conn.label = p.label.slice(0, 80);
			state.attaches.push(p);
			// The answer and what follows it leave in one step (the device holds its lock).
			r.join(conn);
			r.buffer = []; // a parked run's buffer is for a resume: the record covers it
			const { answer, after } = r.attachAnswer(conn, p.sessionId);
			await conn.respond(message.id, answer);
			for (const m of after) await conn.send(m);
			return DEFER;
		};
		for (const method of ['_webacp/queue/remove', '_webacp/queue/send_now']) {
			h[method] = (p, conn) => {
				const live = run04(conn);
				if (!live) throw fail(-32002, 'No agent is running on this channel');
				if (typeof p?.id !== 'string') throw fail(-32602, '`id` is required');
				return method === '_webacp/queue/remove' ? live.queueRemove(p.id) : live.queueSendNow(p.id);
			};
		}
		const list = h['_webacp/conversations']!;
		h['_webacp/conversations'] = (p, conn, m) => {
			if (typeof p?.watch === 'boolean') conn.watching = p.watch;
			return list(p, conn, m);
		};
		h['_webacp/conversations/rename'] = (p, conn) => {
			const recorder = world.recorderOf(conn);
			if (!recorder) throw fail(-32602, 'This app has no folder yet (`_webacp/workspace`)');
			const named = recorder.rename(p);
			state.renames.push(p);
			world.changed(named.sessionId, 'title');
			return named;
		};
	}
	if (world.options.accounts) {
		const listGrants = (conn: Conn) => {
			const owner = world.owners.get(conn.deviceId);
			if (!owner) return { owner: null, grants: [] };
			const now = Date.now();
			// A device with program keys says each grant's `kind` (and keeps an expired program key listed until it is removed).
			const programs = !!world.options.programKeys;
			const grants = (world.deviceGrants.get(conn.deviceId) ?? []).filter((g) => (programs && g.kind === 'program' ? g.owner === owner : g.kind !== 'program' && g.expires > now));
			return {
				owner,
				since: world.accountOf(owner).first,
				grants: grants.map((g) => ({
					key: g.key,
					origin: g.origin,
					label: g.label,
					issued: g.issued,
					expires: g.expires,
					firstUsed: g.firstUsed,
					lastUsed: g.lastUsed,
					this: g.key === conn.key,
					...(programs ? { kind: g.kind ?? 'browser' } : {}),
					...(g.kind === 'program' ? { name: g.name ?? '' } : {}),
				})),
				revokedBefore: world.deviceRevoked.get(conn.deviceId)?.before ?? 0,
			};
		};
		h['_webacp/account'] = (_p, conn) => listGrants(conn);
		h['_webacp/account/revoke'] = async (p, conn) => {
			const owner = world.owners.get(conn.deviceId);
			if (!owner) throw fail(-32001, 'This computer is not signed in to an account');
			// A program channel may revoke only its own key.
			if (conn.program && p?.key !== conn.key) throw fail(-32001, 'A program can revoke only its own key');
			const revoked = world.deviceRevoked.get(conn.deviceId) ?? { keys: new Set<string>(), before: 0 };
			world.deviceRevoked.set(conn.deviceId, revoked);
			const grants = world.deviceGrants.get(conn.deviceId) ?? [];
			let gone: (c: Conn) => boolean;
			let dropped: FakeGrant[];
			if (typeof p?.key === 'string') {
				revoked.keys.add(p.key);
				dropped = grants.filter((g) => g.key === p.key);
				world.deviceGrants.set(conn.deviceId, grants.filter((g) => g.key !== p.key));
				gone = (c) => c.key === p.key;
			} else if (typeof p?.before === 'number') {
				revoked.before = Math.max(revoked.before, Math.min(p.before, Date.now()));
				dropped = grants.filter((g) => g.issued < revoked.before);
				world.deviceGrants.set(conn.deviceId, grants.filter((g) => g.issued >= revoked.before));
				gone = (c) => (!!c.admitted && c.admitted.issued < revoked.before) || (!!c.program && c.program.issued < revoked.before);
			} else throw fail(-32602, 'Say which `key` to revoke, or `before` when (Unix ms)');
			state.revokes.push(p);
			const answer = listGrants(conn);
			// The device lets those channels go at once (the relay then closes them: 4004 with the reason)
			// and, for program keys, removes their registration at the relay (contract §3, §4).
			for (const c of world.conns) {
				if (c.gone || c.deviceId !== conn.deviceId || !gone(c)) continue;
				if (c.account) setTimeout(() => c.kick(4004, "this browser's permission was revoked"), 0);
				else if (c.program) setTimeout(() => c.kick(4004, 'This program key was revoked'), c === conn ? 20 : 0);
			}
			for (const g of dropped) if (g.kind === 'program') setTimeout(() => void world.unregisterProgram(conn.deviceId, g.key), g.key === conn.key ? 30 : 0);
			return answer;
		};
		if (world.options.programKeys) {
			h['_webacp/account/keys/add'] = (p, conn) => addProgramKey(world, conn, p);
			const info = h['_webacp/info']!;
			h['_webacp/info'] = async (p, conn, m) => ({
				...((await info(p, conn, m)) as object),
				programKeys: true,
				...(conn.program ? { program: { origin: conn.program.origin, name: conn.program.name ?? '', expires: conn.program.expires } } : {}),
			});
		}
	}
}

/** `bun tests/fake-relay.ts [port]`: a relay with the scripted agent and auto-approved pairing. */
if (import.meta.main) {
	const world = await new World({ port: Number(process.argv[2] ?? 0), hostname: '127.0.0.1', deviceName: 'fake-computer', autoApprove: 1000 }).start();
	scriptAgent(world);
	console.log(world.relay);
}
