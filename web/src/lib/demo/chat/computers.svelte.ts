// The page's computers: loading this relay's pairing, pairing another
// computer (a code, or an invitation from `webacp link`), their online
// status, switching between them and dropping one.

import { checkCode } from '../../../../../clients/ts/keys.ts';
import { loadAccount } from '../../account.ts';
import { type Device, type Pairing, forgetPairing, loadPairing, pairingStatus, presence, savePairing, startPairing } from '../../pairing.ts';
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
	 * from `webacp link` (#join=…&relay=…) pairs with that device first. */
	async init() {
		const chat = this.chat;
		const join = new URLSearchParams(location.hash.slice(1));
		const invite = join.get('join');
		const open = join.get('c') ?? '';
		if (invite || open) {
			// Keep #c (the conversation to open); a join code is used and dropped.
			const keep = open ? `#c=${encodeURIComponent(open)}` : '';
			history.replaceState(null, '', location.pathname + location.search + keep);
			const relay = join.get('relay');
			if (relay && /^wss?:\/\//.test(relay)) chat.relay = relay;
		}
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
		if (invite) this.beginPairing(!!chat.device, invite);
	}

	/** Pair through an invitation scanned from `webacp link`'s QR code. */
	async join(invite: string, relay?: string) {
		if (relay && relay !== this.chat.relay) {
			this.chat.relay = relay;
			await this.init(); // this relay's own pairing (keys, devices)
		}
		await this.beginPairing(!!this.chat.device, invite);
	}

	async refreshPresence() {
		if (!this.chat.pairing) return;
		const current = this.snapshot();
		for (const d of current.devices) if (d.via !== 'account') this.chat.online[d.id] = await presence(current, d.id);
		await this.chat.refreshAccount();
	}

	async beginPairing(adding = false, invite?: string) {
		const chat = this.chat;
		const run = ++chat.s.pairRun;
		chat.adding = adding;
		chat.joining = !!invite;
		chat.pairState = 'starting';
		chat.pairNote = '';
		try {
			// The same key pairs every device of this page.
			const started = await startPairing(chat.relay, APP_NAME, chat.pairing ? this.snapshot() : undefined, invite);
			if (run !== chat.s.pairRun) return;
			chat.pairCode = started.code;
			chat.pairState = 'waiting';
			while (run === chat.s.pairRun) {
				await sleep(2000);
				if (run !== chat.s.pairRun) return;
				const answer = await pairingStatus(started.pairing, started.code);
				if (answer.status === 'pending') continue;
				chat.pairCode = '';
				if (answer.status === 'approved') {
					const added: Device = { id: answer.device, name: answer.deviceName, pub: answer.devicePub };
					const devices = started.pairing.devices.filter((d) => d.id !== added.id).concat(added);
					chat.pairing = { ...started.pairing, devices, current: added.id };
					await savePairing(this.snapshot());
					chat.pairState = 'idle';
					chat.adding = false;
					chat.joining = false;
					chat.items = [];
					chat.checkNotice = added.pub
						? `Paired with ${added.name ?? added.id}. Check code ${await checkCode(started.pairing.key, added.pub)}: your terminal shows the same six digits.`
						: `Paired with ${added.name ?? added.id}.`;
					chat.conversations.loadHistory();
					await chat.connect();
					this.refreshPresence();
				} else {
					chat.pairState = 'ended';
					chat.joining = false;
					chat.pairNote = answer.status === 'rejected' ? 'The pairing was declined on the computer.' : 'The code expired. Try again.';
				}
				return;
			}
		} catch (error) {
			if (run === chat.s.pairRun) {
				chat.pairState = 'ended';
				chat.joining = false;
				chat.pairNote = message(error);
			}
		}
	}

	cancelPairing() {
		const chat = this.chat;
		chat.s.pairRun++;
		chat.adding = false;
		chat.joining = false;
		chat.pairCode = '';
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
