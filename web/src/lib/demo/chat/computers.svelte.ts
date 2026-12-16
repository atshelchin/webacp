// The page's computers: loading this relay's pairing, pairing another
// computer (a code, or an invitation from `webacp link`), their online
// status, switching between them and dropping one.

import { get } from 'svelte/store';
import { lang, ui } from '../../i18n.ts';
import { validRelay } from '../../../../../clients/ts/invitation.ts';
import { approvedDevice, pairingFetch, rejectionText } from '../../../../../clients/ts/pairing.ts';
import { loadAccount } from '../../account.ts';
import { type Device, type Pairing, forgetPairing, loadPairing, pairingStatus, presence, relayFor, savePairing, startPairing } from '../../pairing.ts';
import type { Chat } from './chat.svelte.ts';
import { ChatPart, message } from './util.ts';

const APP_NAME = 'webacp';
const EXPIRED = 'The code expired. Get a new code or scan a fresh QR code.';

export class Computers extends ChatPart {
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
	async init(hash = location.hash) {
		const chat = this.chat;
		this.cancelPairing();
		const run = chat.s.pairRun;
		const join = new URLSearchParams(hash.slice(1));
		const rawInvite = join.get('join');
		const invite = rawInvite && /^[A-Za-z0-9_-]{1,64}$/.test(rawInvite) ? rawInvite : null;
		const open = join.get('c') ?? '';
		let relay: string | undefined;
		if (rawInvite || open) {
			// Keep #c (the conversation to open); a join code is used and dropped.
			chat.hub.link(open);
			relay = validRelay(join.get('relay') ?? '') ?? undefined;
		}
		chat.connection.openTarget = open;
		chat.connection.disconnect();
		chat.info = null;
		chat.pairing = null;
		chat.account = null;
		chat.offerResume = true;
		let stored: Pairing | undefined;
		try {
			localStorage.setItem('webacp.relay', chat.relay);
			stored = await loadPairing(chat.relay);
		} catch (error) {
			if (run !== chat.s.pairRun) return;
			chat.pairNote = 'Could not load this browser’s pairings. Check site storage and reload the page.';
			console.warn('Could not load pairings', error);
			return;
		}
		if (run !== chat.s.pairRun) return;
		chat.pairing = stored ?? null;
		chat.account = loadAccount(chat.relay);
		chat.accountNote = '';
		chat.upgrade = '';
		await chat.refreshAccount(true);
		if (run !== chat.s.pairRun) return;
		if (chat.pairing && !chat.pairing.current) chat.pairing.current = chat.pairing.devices[0]?.id;
		chat.conversations.loadHistory();
		if (chat.device) await chat.connect();
		if (run !== chat.s.pairRun) return;
		void this.refreshPresence(false);
		if (invite) void this.join(invite, relay);
	}

	/** Pair through an invitation (a `#join` link, or `webacp link`'s QR code). One that names
	 * another relay than the page's waits for the person to agree (`relayAsk`, shown with that
	 * relay's host); the page's own relay never changes. */
	async join(invite: string, relay?: string) {
		const chat = this.chat;
		const bare = (r: string) => r.replace(/\/+$/, '');
		const valid = relay ? validRelay(relay) : null;
		const other = valid && valid !== bare(chat.relay) ? valid : undefined;
		if (!other) return this.beginPairing(!!chat.device, invite);
		this.cancelPairing();
		chat.adding = !!chat.device;
		chat.relayAsk = { invite, relay: other };
	}

	/** The person agreed to pair through the relay the invitation named. */
	async pairThroughRelay() {
		const ask = this.chat.relayAsk;
		if (!ask) return;
		this.chat.relayAsk = null;
		await this.beginPairing(!!this.chat.device, ask.invite, ask.relay);
	}

	async refreshPresence(refreshWallet = true) {
		const { chat } = this;
		const { pairing, s } = chat;
		if (!pairing || s.disposed || s.checkingPresence) return;
		s.checkingPresence = true;
		try {
			const current = this.snapshot();
			for (const d of current.devices) {
				if (d.via === 'account') continue;
				const online = await presence(relayFor(current, d), d.id, s.signal);
				if (s.disposed || pairing !== chat.pairing) return;
				chat.online[d.id] = online;
			}
			if (refreshWallet) await chat.refreshAccount();
		} finally {
			s.checkingPresence = false;
		}
	}

	/** `through`: another relay than the page's, for this device only (`join`). */
	async beginPairing(adding = false, invite?: string, through?: string) {
		const chat = this.chat;
		this.cancelPairing();
		const run = chat.s.pairRun;
		const controller = new AbortController();
		chat.s.pairAbort = controller;
		const ask = pairingFetch(fetch, controller.signal);
		chat.adding = adding;
		chat.joining = !!invite;
		chat.pairState = 'starting';
		const end = (note: string) => {
			if (run !== chat.s.pairRun) return;
			this.cancelPairing();
			chat.adding = adding;
			chat.pairState = 'ended';
			chat.pairNote = note;
		};
		try {
			// The same key pairs every device of this page.
			const started = await startPairing(chat.relay, APP_NAME, chat.pairing ? this.snapshot() : undefined, invite, through, ask);
			if (run !== chat.s.pairRun) return;
			chat.pairCode = started.code;
			chat.pairState = 'waiting';
			// Use the relay's deadline, including after a suspended tab wakes.
			// Expire the command even when a status request is still in flight.
			let timer: ReturnType<typeof setTimeout>;
			let poll: ReturnType<typeof setTimeout>;
			let wake: (() => void) | undefined;
			const tick = () => {
				const left = started.expires - Date.now();
				if (left <= 0) return end(EXPIRED);
				chat.pairSeconds = Math.ceil(left / 1000);
				timer = setTimeout(tick, left % 1000 || 1000);
			};
			controller.signal.addEventListener('abort', () => {
				clearTimeout(timer);
				clearTimeout(poll);
				wake?.();
			}, { once: true });
			tick();
			while (run === chat.s.pairRun) {
				await new Promise<void>((resolve) => {
					wake = resolve;
					poll = setTimeout(resolve, 2000);
				});
				if (run !== chat.s.pairRun) return;
				if (Date.now() >= started.expires) return end(EXPIRED);
				const answer = await pairingStatus(started.via, started.request, ask);
				if (run !== chat.s.pairRun) return;
				if (Date.now() >= started.expires) return end(EXPIRED);
				if (answer.status === 'pending') continue;
				if (answer.status === 'check') {
					// Shown while the person compares it on the computer and approves there.
					chat.pairCheck = answer.checkCode;
					continue;
				}
				if (answer.status === 'approved') {
					// Only with the computer's own key: else nothing could be encrypted or checked (thrown, shown below).
					const added: Device = { ...(await approvedDevice(answer)), ...(through ? { relay: through } : {}) };
					if (run !== chat.s.pairRun) return;
					const devices = started.pairing.devices.filter((d) => d.id !== added.id).concat(added);
					const paired = { ...started.pairing, devices, current: added.id };
					controller.abort();
					await savePairing(paired);
					if (run !== chat.s.pairRun) return;
					this.#clearPairing();
					const next = chat.device ? chat.hub.replaceDevice() : chat;
					next.pairing = paired;
					next.checkNotice = ui(get(lang)).pairing.pairedBanner(added.name ?? added.id, answer.checkCode ?? '');
					next.conversations.loadHistory();
					await next.connect();
					if (!next.s.disposed) void next.computers.refreshPresence();
				} else {
					end(answer.status === 'rejected' ? rejectionText(answer.reason) : EXPIRED);
				}
				return;
			}
		} catch (error) {
			end(message(error));
		}
	}

	cancelPairing() {
		this.chat.s.pairRun++;
		this.#clearPairing();
	}

	#clearPairing() {
		const chat = this.chat;
		chat.s.pairAbort?.abort();
		chat.s.pairAbort = undefined;
		chat.relayAsk = null;
		chat.adding = false;
		chat.joining = false;
		chat.pairNote = '';
		chat.pairSeconds = 0;
		chat.pairCode = '';
		chat.pairCheck = '';
		chat.pairState = 'idle';
	}

	async dropDevice(id: string | undefined) {
		const chat = this.chat;
		if (!chat.pairing || chat.s.disposed || chat.pairing.current !== id) return;
		const pairing = this.snapshot();
		pairing.devices = pairing.devices.filter((d) => d.id !== id);
		pairing.current = pairing.devices[0]?.id;
		const note = chat.pairNote;
		const next = chat.hub.replaceDevice();
		if (note) {
			next.pairNote = note;
			next.pairState = 'ended';
		}
		if (!pairing.devices.length) {
			await forgetPairing(next.relay);
			return;
		}
		await this.#activate(next, pairing);
	}

	async useDevice(id: string) {
		const chat = this.chat;
		if (!chat.pairing || chat.s.disposed || id === chat.pairing.current || !chat.pairing.devices.some((d) => d.id === id)) return;
		const pairing = this.snapshot();
		pairing.current = id;
		await this.#activate(chat.hub.replaceDevice(), pairing);
	}

	async #activate(next: Chat, pairing: Pairing) {
		next.pairing = pairing;
		next.conversations.loadHistory();
		await savePairing(pairing);
		if (!next.s.disposed) await next.connect();
	}
}
