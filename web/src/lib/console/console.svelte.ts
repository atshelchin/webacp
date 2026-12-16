// The console's state (webacp DESIGN.md §16): the wallet sign-in, the
// computers that signed in with it, and the one being managed, over an
// end-to-end encrypted connection that carries the owner's permission.

import { accountDevices, forgetAccount, loadAccount, revokeAtRelay, saveAccount, signIn, SignInExpired, sub3Base, usable, type Account } from '../account.ts';
import {
	browserLabel,
	upgradeLink as upgradeUrl,
	type OwnedDevice as AccountDevice,
	type WebAcpAccount as AccountState
} from '../../../../clients/ts/accounts.ts';
import { unb64url } from '../../../../clients/ts/base64url.ts';
import { connectUrl, newPairing } from '../../../../clients/ts/pairing.ts';
import { loadPairing, savePairing, type Pairing } from '../pairing.ts';
import { REFUSED, WebAcp, type DeviceStatus } from '../webacp.ts';

export const PUBLIC_RELAY = 'wss://relay.webacp.dev';
/** The membership webacp sells on sub3, and its monthly tier. */
export const PRODUCT = 'webacp/relay';
export const TIER = 'pro';

export interface ManagedAgent {
	id: string;
	name: string;
	available: boolean;
	install: 'npm' | 'installer' | null;
	login: boolean;
	keys: string[];
	keysSet: string[];
	signedIn: boolean | null;
	/** Ways to work without a login of its own (goose on Claude Code's sign-in). */
	choices: { id: string; label: string; uses: string | null }[];
	chosen: string | null;
	/** What the sign-in button says, when "Sign in" is not enough. */
	loginLabel: string | null;
	/** A few words on how it is signed in, or on its setup (never an account's address). */
	detail: string | null;
	/** The last check or try (`_webacp/manage/check`, `try`). */
	checked: Checked | null;
}

export interface Checked {
	starts: boolean;
	needsSignIn?: boolean;
	authMethods?: { id: string; name: string; description: string | null }[] | null;
	error?: string;
	reply?: string;
	tried: boolean;
	seconds: number;
	at: number;
}

/** What a terminal on the computer sends back. */
export interface TerminalListener {
	output: (bytes: Uint8Array) => void;
	exit: (code: number | null) => void;
}

export interface Job {
	job: string;
	agent: string;
	kind: 'install' | 'login';
	state: 'running' | 'done' | 'failed' | 'cancelled';
	output: string;
	url: string | null;
	code: string | null;
	prompt: 'code' | null;
	detail: string;
}

export interface Grant {
	key: string;
	origin: string;
	label: string;
	issued: number;
	expires: number;
	lastUsed: number;
	this: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export class Console {
	relay = $state(localStorage.getItem('webacp.relay') ?? (import.meta.env.DEV ? 'ws://127.0.0.1:8787' : PUBLIC_RELAY));
	#pairing: Pairing | null = null;
	account = $state<Account | null>(null);
	membership = $state<AccountState | null>(null);
	computers = $state<AccountDevice[]>([]);
	note = $state('');
	signingIn = $state(false);
	loading = $state(false);

	// The computer being managed.
	selected = $state('');
	status = $state<DeviceStatus>('closed');
	encrypted = $state(false);
	version = $state('');
	os = $state('');
	canManage = $state<boolean | null>(null);
	agents = $state<ManagedAgent[]>([]);
	jobs = $state<Record<string, Job>>({});
	grants = $state<Grant[]>([]);
	computerNote = $state('');
	/** Where to pay, when the free week is over and a computer refused us. */
	upgrade = $state('');
	#conn: WebAcp | null = null;
	#terminals = new Map<string, TerminalListener>();

	get computer() {
		return this.computers.find((c) => c.id === this.selected);
	}

	/** Where to buy or renew the membership, for this wallet. */
	get checkout() {
		const user = this.account ? `&user=${this.account.address}` : '';
		return `${sub3Base()}/checkout?product=${PRODUCT}&item=${TIER}${user}`;
	}

	/** The membership on sub3's own page: when it ends, the payments made, renewing (sub3.dev/account). */
	get manage() {
		return `${sub3Base()}/account?product=${PRODUCT}`;
	}

	async init() {
		this.#pairing = (await loadPairing(this.relay)) ?? null;
		this.account = loadAccount(this.relay);
		if (this.account && !usable(this.account, this.#pairing?.key)) {
			this.note = 'Your wallet sign-in has ended. Sign in again.';
			this.account = null;
		}
		await this.refresh();
	}

	async signIn() {
		this.signingIn = true;
		this.note = '';
		try {
			if (!this.#pairing) {
				this.#pairing = await newPairing(this.relay);
				await savePairing($state.snapshot(this.#pairing) as Pairing);
			}
			const account = await signIn(this.#pairing.key);
			saveAccount(this.relay, account);
			this.account = account;
			await this.refresh();
		} catch (e) {
			this.note = message(e);
		} finally {
			this.signingIn = false;
		}
	}

	signOut() {
		this.#close();
		forgetAccount(this.relay);
		this.account = null;
		this.membership = null;
		this.computers = [];
		this.selected = '';
	}

	/** The wallet's computers, and its free week or membership. */
	async refresh() {
		if (!this.account) return;
		this.loading = true;
		try {
			const { devices, account } = await accountDevices(this.relay, this.account);
			this.computers = devices;
			this.membership = account;
			if (this.selected && !devices.some((d) => d.id === this.selected)) this.select('');
		} catch (e) {
			if (e instanceof SignInExpired) {
				this.note = 'Your wallet sign-in has ended. Sign in again.';
				this.signOut();
			} else this.note = message(e);
		} finally {
			this.loading = false;
		}
	}

	#close() {
		this.#conn?.close();
		this.#conn = null;
		this.#terminals.clear();
		this.status = 'closed';
		this.encrypted = false;
		this.canManage = null;
		this.agents = [];
		this.grants = [];
		this.jobs = {};
		this.version = '';
	}

	#selectGen = 0;
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;

	dispose() {
		this.#selectGen++;
		if (this.#reconnectTimer) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
		this.selected = '';
		this.#close();
	}

	/** Manage `id` ('' to go back to the list). */
	async select(id: string) {
		const gen = ++this.#selectGen;
		if (this.#reconnectTimer) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
		this.#close();
		this.selected = id;
		this.computerNote = '';
		this.upgrade = '';
		const target = this.computer;
		if (!target || !this.account || !this.#pairing) return;
		const pairing = $state.snapshot(this.#pairing) as Pairing;
		const account = this.account;
		const url = await connectUrl(pairing, target.id, account.token);
		if (gen !== this.#selectGen) return;
		const conn: WebAcp = new WebAcp({
			url,
			e2e: { signingKey: pairing.keys.privateKey, device: target.id, devicePub: target.pub, grant: account.grant, label: `${browserLabel()} (console)` },
			onStatus: (next, detail) => {
				if (this.#conn !== conn) return;
				this.status = next;
				this.encrypted = conn.encrypted;
				if (next === 'online') this.load();
				if (next === 'closed') {
					const reason = detail?.reason ?? '';
					if (reason.startsWith('upgrade_required')) this.upgrade = upgradeUrl(reason) || this.checkout;
					else if (detail?.code === REFUSED || detail?.code === 4003 || detail?.code === 4001) this.computerNote = reason;
					else if (detail?.code !== 1000 && this.selected === target.id && gen === this.#selectGen) {
						this.#reconnectTimer = setTimeout(() => {
							this.#reconnectTimer = null;
							if (this.selected === target.id && this.status === 'closed' && gen === this.#selectGen) this.select(target.id);
						}, 3000);
					}
				}
			},
			onRequest: async (method) => {
				throw new Error(`${method} is not handled by the console`);
			},
			onNotification: (method, params) => {
				if (this.#conn !== conn) return;
				const listener = this.#terminals.get(params?.term);
				if (method === '_webacp/manage/terminal/output') listener?.output(unb64url(params.data));
				else if (method === '_webacp/manage/terminal/exit') {
					listener?.exit(params.code ?? null);
					this.#terminals.delete(params.term);
				}
			}
		});
		this.#conn = conn;
	}

	async #request<T = any>(method: string, params: unknown = {}): Promise<T> {
		if (!this.#conn || this.status !== 'online') throw new Error('The computer is not connected');
		return this.#conn.request<T>(method, params);
	}

	/** What the computer says: may we manage it, its agents, its browsers. */
	async load() {
		try {
			const info = await this.#request('_webacp/info');
			this.version = info.version;
			this.canManage = !!info.manage;
			if (!info.manage) {
				this.computerNote = `This computer runs webacp ${info.version}: update it (webacp update) to manage it from here.`;
			} else {
				const manage = await this.#request('_webacp/manage');
				this.agents = manage.agents;
				this.os = manage.os;
				for (const job of manage.jobs as Job[]) if (job.state === 'running') this.#follow(job.job);
			}
			const list = await this.#request('_webacp/account');
			this.grants = list.grants ?? [];
		} catch (e) {
			this.computerNote = message(e);
		}
	}

	async #reloadAgents() {
		try {
			this.agents = (await this.#request('_webacp/manage')).agents;
		} catch {
			// keep what we have
		}
	}

	/** Watch a job until it ends; the agents are read again then. */
	async #follow(job: string) {
		const gen = this.#selectGen;
		for (;;) {
			if (gen !== this.#selectGen) return;
			let snap: Job;
			try {
				snap = await this.#request<Job>('_webacp/manage/job', { job });
			} catch {
				return;
			}
			if (gen !== this.#selectGen) return;
			this.jobs = { ...this.jobs, [snap.agent]: snap };
			if (snap.state !== 'running') {
				await this.#reloadAgents();
				return;
			}
			await sleep(1000);
		}
	}

	async install(id: string) {
		try {
			const { job } = await this.#request('_webacp/manage/install', { id });
			this.#follow(job);
		} catch (e) {
			this.computerNote = message(e);
		}
	}

	async login(id: string) {
		try {
			const { job } = await this.#request('_webacp/manage/login', { id });
			this.#follow(job);
		} catch (e) {
			this.computerNote = message(e);
		}
	}

	async answer(job: Job, text: string) {
		const snap = await this.#request<Job>('_webacp/manage/job/input', { job: job.job, text });
		this.jobs = { ...this.jobs, [snap.agent]: snap };
	}

	async cancel(job: Job) {
		const snap = await this.#request<Job>('_webacp/manage/job/cancel', { job: job.job });
		this.jobs = { ...this.jobs, [snap.agent]: snap };
	}

	dismiss(agent: string) {
		const { [agent]: _, ...rest } = this.jobs;
		this.jobs = rest;
	}

	async setKey(id: string, name: string, value: string | null) {
		const { keysSet } = await this.#request('_webacp/manage/key', { id, name, value });
		this.agents = this.agents.map((a) => (a.id === id ? { ...a, keysSet } : a));
	}

	/** Start the agent to see that it works; with `trying`, send it one short message. */
	async check(id: string, trying: boolean) {
		const checked = await this.#request<Checked>(trying ? '_webacp/manage/try' : '_webacp/manage/check', { id });
		this.agents = this.agents.map((a) => (a.id === id ? { ...a, checked } : a));
	}

	/** Use a choice instead of a login (null: stop using it). */
	async use(id: string, choice: string | null) {
		const { chosen } = await this.#request('_webacp/manage/use', { id, choice });
		this.agents = this.agents.map((a) => (a.id === id ? { ...a, chosen } : a));
	}

	/** A terminal on the computer: its shell, as if logged in there. */
	async openTerminal(cols: number, rows: number, listener: TerminalListener): Promise<string> {
		const { term } = await this.#request('_webacp/manage/terminal/open', { cols, rows });
		this.#terminals.set(term, listener);
		return term;
	}
	terminalInput(term: string, data: string) {
		this.#conn?.notify('_webacp/manage/terminal/input', { term, data });
	}
	terminalResize(term: string, cols: number, rows: number) {
		this.#conn?.notify('_webacp/manage/terminal/resize', { term, cols, rows });
	}
	closeTerminal(term: string) {
		this.#terminals.delete(term);
		this.#conn?.notify('_webacp/manage/terminal/close', { term });
	}

	async restart() {
		await this.#request('_webacp/manage/restart');
		this.computerNote = 'Restarting webacp on the computer…';
	}

	async revoke(key: string) {
		const { grants } = await this.#request('_webacp/account/revoke', { key });
		if (this.account) await revokeAtRelay(this.relay, this.account, { key });
		this.grants = grants;
	}

	/** Every browser signed in until now is shut out, this one too. */
	async revokeAll() {
		const before = Date.now();
		await this.#request('_webacp/account/revoke', { before }).catch(() => {});
		if (this.account) await revokeAtRelay(this.relay, this.account, { before });
		this.signOut();
		this.note = 'Every browser signed in until now is shut out, this one too. Sign in again to go on.';
	}
}
