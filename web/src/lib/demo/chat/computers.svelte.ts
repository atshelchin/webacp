// The page's computers: loading this relay's pairing, pairing another
// computer (a code, or an invitation from `webacp link`), their online
// status, switching between them and dropping one.

import { approvedDevice, rejectionText } from '../../../../../clients/ts/pairing.ts';
import { loadAccount } from '../../account.ts';
import { type Device, type Pairing, forgetPairing, loadPairing, pairingStatus, presence, relayFor, savePairing, startPairing } from '../../pairing.ts';
import type { Chat } from './chat.svelte.ts';
import { sleep, message } from './util.ts';

const APP_NAME = 'webacp demo';

export class Computers {
	readonly chat: Chat;

	constructor(chat: Chat) {
		this.chat = chat;
	}

	snapshot = () => $state.snapshot(this.chat.pairing) as Pairing;

	deviceLabel(d: Device) {
		const name = d.name ?? d.id.slice(0, 8);
		const twins = this.chat.pairing?.devices.filter((o) => (o.name ?? o.id.slice(0, 8)) === name).length ?? 0;
		return twins > 1 ? `${name} · ${d.id.slice(0, 4)}` : name;
	}

	// ---- Wiring --------------------------------------------------------------
	/** Load this relay's pairing; connect if a device approved it. A link
	 * from `webacp link` (#join=…&relay=…) pairs with that device first. Its
	 * relay is for that device only: anyone can make such a link, and the
	 * page's relay carries the sign-in and every other computer's traffic. */
	async init() {
		const chat = this.chat;
		const join = new URLSearchParams(location.hash.slice(1));
		const invite = join.get('join');
		const open = join.get('c') ?? '';
		let relay: string | undefined;
		if (invite || open) {
			// Keep #c (the conversation to open); a join code is used and dropped.
			const keep = open ? `#c=${encodeURIComponent(open)}` : '';
			history.replaceState(null, '', location.pathname + location.search + keep);
			relay = join.get('relay') ?? undefined;
		}
		chat.relayAsk = null;
		chat.connection.openTarget = open;
		localStorage.setItem('webacp.relay', chat.relay);
		chat.conn?.close();
		chat.conn = null;
		chat.info = null;
		chat.status = 'closed';
		chat.pairCode = '';
		chat.pairState = 'idle';
		chat.adding = false;
		chat.offerResume = true;
		chat.pairing = (await loadPairing(chat.relay)) ?? null;
		chat.account = loadAccount(chat.relay);
		chat.accountNote = '';
		chat.upgrade = '';
		await chat.refreshAccount();
		if (chat.pairing && !chat.pairing.current) chat.pairing.current = chat.pairing.devices[0]?.id;
		chat.conversations.loadHistory();
		if (chat.device) await chat.connect();
		this.refreshPresence();
		if (invite) void this.join(invite, relay);
	}

	/** Pair through an invitation (a `#join` link, or `webacp link`'s QR code). One that names
	 * another relay than the page's waits for the person to agree (`relayAsk`, shown with that
	 * relay's host); the page's own relay never changes. */
	async join(invite: string, relay?: string) {
		const chat = this.chat;
		const bare = (r: string) => r.replace(/\/+$/, '');
		const other = relay && /^wss?:\/\/[^/]/.test(relay) && bare(relay) !== bare(chat.relay) ? bare(relay) : undefined;
		if (!other) return this.beginPairing(!!chat.device, invite);
		chat.s.pairRun++;
		chat.adding = !!chat.device;
		chat.joining = false;
		chat.pairCode = '';
		chat.pairNote = '';
		chat.pairState = 'idle';
		chat.relayAsk = { invite, relay: other };
	}

	/** The person agreed to pair through the relay the invitation named. */
	async pairThroughRelay() {
		const ask = this.chat.relayAsk;
		if (!ask) return;
		this.chat.relayAsk = null;
		await this.beginPairing(!!this.chat.device, ask.invite, ask.relay);
	}

	async refreshPresence() {
		if (!this.chat.pairing) return;
		const current = this.snapshot();
		for (const d of current.devices) if (d.via !== 'account') this.chat.online[d.id] = await presence(relayFor(current, d), d.id);
		await this.chat.refreshAccount();
	}

	/** `through`: another relay than the page's, for this device only (`join`). */
	async beginPairing(adding = false, invite?: string, through?: string) {
		const chat = this.chat;
		const run = ++chat.s.pairRun;
		chat.adding = adding;
		chat.joining = !!invite;
		chat.pairState = 'starting';
		chat.pairCheck = '';
		chat.pairNote = '';
		chat.relayAsk = null;
		try {
			// The same key pairs every device of this page.
			const started = await startPairing(chat.relay, APP_NAME, chat.pairing ? this.snapshot() : undefined, invite, through);
			if (run !== chat.s.pairRun) return;
			chat.pairCode = started.code;
			chat.pairState = 'waiting';
			while (run === chat.s.pairRun) {
				await sleep(2000);
				if (run !== chat.s.pairRun) return;
				const answer = await pairingStatus(started.via, started.request);
				if (answer.status === 'pending') continue;
				if (answer.status === 'check') {
					// Shown while the person compares it on the computer and approves there.
					chat.pairCheck = answer.checkCode;
					continue;
				}
				chat.pairCode = '';
				chat.pairCheck = '';
				if (answer.status === 'approved') {
					// Only with the computer's own key: else nothing could be encrypted or checked (thrown, shown below).
					const added: Device = { ...(await approvedDevice(answer)), ...(through ? { relay: through } : {}) };
					const devices = started.pairing.devices.filter((d) => d.id !== added.id).concat(added);
					chat.pairing = { ...started.pairing, devices, current: added.id };
					await savePairing(this.snapshot());
					chat.pairState = 'idle';
					chat.adding = false;
					chat.joining = false;
					chat.items = [];
					chat.checkNotice = `Paired with ${added.name ?? added.id}, check code ${answer.checkCode ?? ''}. Everything between this page and it is encrypted end to end.`;
					chat.conversations.loadHistory();
					await chat.connect();
					this.refreshPresence();
				} else {
					chat.pairState = 'ended';
					chat.joining = false;
					chat.pairNote = answer.status === 'rejected' ? rejectionText(answer.reason) : 'The code expired. Try again.';
				}
				return;
			}
		} catch (error) {
			if (run === chat.s.pairRun) {
				chat.pairState = 'ended';
				chat.joining = false;
				chat.pairCheck = '';
				chat.pairNote = message(error);
			}
		}
	}

	cancelPairing() {
		const chat = this.chat;
		chat.s.pairRun++;
		chat.relayAsk = null;
		chat.adding = false;
		chat.joining = false;
		chat.pairCode = '';
		chat.pairCheck = '';
		chat.pairState = 'idle';
	}

	async dropCurrentDevice() {
		const chat = this.chat;
		chat.s.pairRun++;
		chat.conn?.close();
		chat.conn = null;
		chat.info = null;
		chat.lifecycle.resetSession();
		chat.status = 'closed';
		await this.dropDevice(chat.pairing?.current);
	}

	async dropDevice(id: string | undefined) {
		const chat = this.chat;
		if (!chat.pairing) return;
		chat.pairing.devices = chat.pairing.devices.filter((d) => d.id !== id);
		if (chat.pairing.devices.length === 0) {
			await forgetPairing(chat.relay);
			chat.pairing = null;
			return;
		}
		chat.pairing.current = chat.pairing.devices[0].id;
		await savePairing(this.snapshot());
		chat.conversations.loadHistory();
		await chat.connect();
	}

	async useDevice(id: string) {
		const chat = this.chat;
		if (!chat.pairing || id === chat.pairing.current) return;
		chat.info = null;
		chat.pairing.current = id;
		await savePairing(this.snapshot());
		chat.conversations.loadHistory();
		await chat.connect();
	}
}
