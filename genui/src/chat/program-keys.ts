// Keys for programs (docs/programs.md): a person signed in here, connected to their computer,
// makes a key with which a program of their own (no browser) connects to that computer as this
// app and this account. The page makes an extractable Ed25519 pair, the owner signs sub3's
// program grant for its public key (a popup), the computer registers it
// (`_webacp/account/keys/add`), and the secret string goes to the person once.
//
// Nothing keeps the secret: not storage, not a signal, not a log, not an error message. The
// pair is made when the panel opens (the click must open sub3's popup at once: popup blockers
// want the click's user activation) and dropped once used or when the panel closes.
//
// A chunk of its own (HubImpl.programKeys loads it); the views are src/chat-ui/programs.ts.
import { computed, signal } from '../signal.ts';
import { cleanKeyName, encodeSecret, originOk, seedOfPkcs8 } from '../program-secret.ts';
import { b64url } from '../../../clients/ts/base64url.ts';
import { RpcError } from '../../../clients/ts/rpc.ts';
import type { HubImpl } from './hub.ts';
import type { ProgramKeyErrorCode, ProgramKeyInfo, ProgramKeys, ProgramKeysState, ProgramKeysWhyNot } from './types.ts';
import { isObject, num, readJson, str, writeJson, writeText } from './util.ts';

/** The validities a person can choose (days); never unlimited. */
export const KEY_DAYS = [30, 90, 365] as const;

/** How long "sub3 cannot make program keys" is believed before asking sub3 again by itself. */
const SUB3_MEMORY = 24 * 3600_000;

export class ProgramKeyError extends Error {
	readonly code: ProgramKeyErrorCode;
	/** The computer's or sub3's own words, when they gave a reason (never anything secret). */
	readonly detail: string;
	constructor(code: ProgramKeyErrorCode, detail = '') {
		super(detail ? `${code}: ${detail}` : code);
		this.code = code;
		this.detail = detail;
		this.name = 'ProgramKeyError';
	}
}

const no = (why: ProgramKeysWhyNot): ProgramKeysState => ({ can: false, why });

export function createProgramKeys(hub: HubImpl): ProgramKeys {
	const prefsKey = hub.key('programKeys.sub3');
	const remembered = () => {
		const kept = readJson<{ at?: number }>(hub.env.prefs, prefsKey, {}, isObject);
		return typeof kept.at === 'number' && hub.env.now() - kept.at < SUB3_MEMORY;
	};
	const sub3Off = signal(remembered());
	/** The current computer's owner as it said (`_webacp/account`); unknown until asked. */
	const owner = signal<{ device: string; owner: string | null } | null>(null);
	const changed = signal(0);
	let pending: { keys: CryptoKeyPair; pub: string } | null = null;
	let preparing: Promise<void> | null = null;

	const state = computed<ProgramKeysState>(() => {
		const c = hub.current.get();
		const device = hub.device.get();
		hub.accountView.get(); // a sign-in or sign-out decides again
		const info = hub.info.get();
		if (c.status.get() !== 'online' || !device) return no('offline');
		const link = hub.options.account;
		if (!link) return no(device.via === 'pairing' ? 'pairing' : 'signed-out');
		const session = link.session();
		if (!session || link.mismatch()) return no('signed-out');
		if (info?.programKeys !== true) return no('old-device');
		const known = owner.get();
		// Connected by account, the owner is this wallet by construction; by pairing, the computer says.
		if (device.via === 'pairing' && known?.device === device.id && known.owner !== session.address.toLowerCase()) return no('not-owner');
		if (!link.programGrant || sub3Off.get()) return no('sub3');
		return { can: true };
	});

	let prepareGen = 0;

	async function prepare(): Promise<void> {
		if (pending) return;
		const gen = prepareGen;
		preparing ??= (async () => {
			// Extractable: its seed goes into the secret string once, and nowhere else.
			const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
			const pub = b64url(await crypto.subtle.exportKey('raw', keys.publicKey));
			if (gen === prepareGen) pending = { keys, pub };
		})().finally(() => (preparing = null));
		return preparing;
	}

	function discard() {
		prepareGen++;
		pending = null;
	}

	async function create(name: string, days: 30 | 90 | 365): Promise<string> {
		// Everything before sub3's popup is synchronous: the click's activation must reach window.open.
		if (!state.peek().can) throw new ProgramKeyError('not-allowed');
		const label = cleanKeyName(String(name ?? ''));
		if (!label) throw new ProgramKeyError('name');
		if (!(KEY_DAYS as readonly number[]).includes(days)) throw new ProgramKeyError('days');
		const link = hub.options.account!;
		const session = link.session()!;
		// The computer the key is for: its id is in the signed text (the label `program-<id>`), so the
		// key cannot be added to the owner's other computers.
		const computer = hub.deviceNow();
		if (!computer?.pub) throw new ProgramKeyError('offline');
		let pair = pending;
		pending = null; // one key per attempt, used or not
		if (!pair) {
			await prepare(); // not ready yet: the popup may then be blocked (said so below)
			pair = pending;
			pending = null;
		}
		if (!pair) {
			const keys = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
			pair = { keys, pub: b64url(await crypto.subtle.exportKey('raw', keys.publicKey)) };
		}
		let grant: Awaited<ReturnType<NonNullable<typeof link.programGrant>>>;
		try {
			grant = await link.programGrant!(pair.pub, days, computer.id);
		} catch (error) {
			void prepare().catch(() => {});
			const code = (error as { code?: unknown })?.code;
			if (code === 'blocked') throw new ProgramKeyError('blocked');
			if (code === 'cancelled' || code === 'closed' || code === 'timeout') throw new ProgramKeyError('cancelled');
			if (code === 'unsupported') {
				writeJson(hub.env.prefs, prefsKey, { at: hub.env.now() });
				sub3Off.set(true);
				throw new ProgramKeyError('sub3');
			}
			throw new ProgramKeyError('failed', code === 'invalid' ? 'sub3 answered something that does not check out' : '');
		}
		try {
			if (grant.address.toLowerCase() !== session.address.toLowerCase()) throw new ProgramKeyError('wallet');
			const conn = hub.onlineConnection();
			const target = hub.deviceNow();
			// Still the computer the owner signed for (the person may have switched meanwhile).
			if (!conn || !target?.pub || target.id !== computer.id) throw new ProgramKeyError('offline');
			// The app's own rules on the computer first: a program's sessions in the app folder get the same persona.
			await hub.deviceRules(conn).catch(() => false);
			let added: any;
			try {
				added = await conn.request('_webacp/account/keys/add', { name: label, grant: { message: grant.message, signature: grant.signature } });
			} catch (error) {
				if (error instanceof RpcError && error.code === -32000) throw new ProgramKeyError('offline');
				throw new ProgramKeyError('refused', error instanceof Error ? error.message.slice(0, 300) : '');
			}
			if (!isObject(added) || added.key !== pair.pub || typeof added.origin !== 'string' || !originOk(added.origin) || typeof added.expires !== 'number' || !(added.expires > hub.env.now())) {
				throw new ProgramKeyError('failed', 'the computer answered something unexpected');
			}
			const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.keys.privateKey));
			const seed = seedOfPkcs8(pkcs8);
			try {
				const keyName = typeof added.name === 'string' && cleanKeyName(added.name) === added.name ? added.name : label;
				return encodeSecret({ relay: hub.relay.peek(), device: target.id, devicePub: target.pub, seed: b64url(seed), key: pair.pub, origin: added.origin, name: keyName, expires: added.expires });
			} finally {
				seed.fill(0);
				pkcs8.fill(0);
				changed.set(changed.peek() + 1);
			}
		} finally {
			void prepare().catch(() => {});
		}
	}

	async function list(): Promise<ProgramKeyInfo[] | null> {
		const conn = hub.onlineConnection();
		const device = hub.deviceNow()?.id ?? '';
		if (!conn) return null;
		let r: any;
		try {
			r = await conn.request('_webacp/account');
		} catch {
			return null;
		}
		owner.set({ device, owner: typeof r?.owner === 'string' ? r.owner.toLowerCase() : null });
		const grants: unknown[] = Array.isArray(r?.grants) ? r.grants : [];
		return grants
			.filter((g): g is Record<string, any> => isObject(g) && g.kind === 'program' && typeof g.key === 'string')
			.slice(0, 200)
			.map((g) => ({
				key: str(g.key, 64),
				name: str(g.name, 80),
				origin: str(g.origin, 300),
				issued: num(g.issued),
				expires: num(g.expires),
				firstUsed: num(g.firstUsed),
				lastUsed: num(g.lastUsed),
			}));
	}

	async function revoke(key: string): Promise<void> {
		try {
			await hub.revokeBrowser(key);
		} catch {
			throw new ProgramKeyError('offline');
		} finally {
			changed.set(changed.peek() + 1);
		}
	}

	function retrySub3() {
		writeText(hub.env.prefs, prefsKey, null);
		sub3Off.set(false);
	}

	return { state, changed, prepare, discard, create, list, revoke, retrySub3 };
}
