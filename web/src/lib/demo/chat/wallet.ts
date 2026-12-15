// ---- Wallet sign-in (account.ts, PROTOCOL.md §2.8) -----------------------
// Signing in with the wallet: the computers that signed in with it join the
// list, the free week or membership, the browsers a computer lets in through
// it and revoking them.

import { newPairing } from '../../../../../clients/ts/pairing.ts';
import { accountDevices, forgetAccount, revokeAtRelay, saveAccount, signIn, SignInExpired, usable } from '../../account.ts';
import { type Device, savePairing } from '../../pairing.ts';
import type { Chat } from './chat.svelte.ts';
import type { Grant } from './types.ts';
import { message, short } from './util.ts';

export class Wallet {
	readonly chat: Chat;

	constructor(chat: Chat) {
		this.chat = chat;
	}

	/** Sign in with the wallet; the computers that signed in with it join the list. */
	async signInWithWallet() {
		const chat = this.chat;
		if (chat.signingIn || chat.s.disposed) return;
		const previous = chat.account;
		chat.signingIn = true;
		chat.accountNote = '';
		try {
			if (!chat.pairing) {
				const pairing = await newPairing(chat.relay);
				if (chat.s.disposed || chat.pairing) return;
				chat.pairing = pairing;
				await savePairing(chat.computers.snapshot());
			}
			if (chat.s.disposed) return;
			const key = chat.pairing.key;
			const account = await signIn(key);
			if (chat.s.disposed || chat.pairing?.key !== key || chat.account !== previous) return;
			saveAccount(chat.relay, account);
			chat.account = account;
			chat.upgrade = '';
			const had = chat.device;
			await this.refreshAccount();
			if (chat.s.disposed || chat.account?.token !== account.token) return;
			if (!chat.pairing?.devices.some((d) => d.via === 'account')) {
				chat.accountNote = `Signed in as ${short(account.address)}. No computer has signed in with this wallet yet: run \`webacp login\` on yours, then come back.`;
			} else if (!had || chat.status !== 'online') {
				chat.conversations.loadHistory();
				await chat.connect();
			}
		} catch (error) {
			chat.accountNote = message(error);
		} finally {
			chat.signingIn = false;
		}
	}

	/** Ask the relay for the wallet's computers again (and the free week, the
	 * membership); they join the list beside the paired ones. */
	async refreshAccount(initial = false) {
		const chat = this.chat;
		if (!chat.pairing || !chat.account || chat.s.disposed) return;
		if (!usable(chat.account, chat.pairing.key)) {
			chat.accountState = null;
			chat.accountNote = 'Your wallet sign-in has ended: sign in again to reach the computers that signed in with it.';
			await this.#updateDevices([], initial);
			return;
		}
		const { relay, pairing, account: session } = chat;
		const current = () => !chat.s.disposed && chat.account === session && chat.relay === relay && chat.pairing === pairing;
		try {
			const { devices, account } = await accountDevices(relay, session, chat.s.signal);
			if (!current()) return;
			chat.accountState = account;
			const paired = chat.pairing.devices.filter((d) => d.via !== 'account');
			const found = devices
				.filter((d) => !paired.some((p) => p.id === d.id))
				.map((d) => ({ id: d.id, name: d.name || undefined, pub: d.pub, via: 'account' as const }));
			for (const d of devices) chat.online[d.id] = d.online;
			await this.#updateDevices(found, initial);
		} catch (error) {
			if (!current()) return;
			chat.accountNote =
				error instanceof SignInExpired ? 'Your wallet sign-in has ended: sign in again to reach the computers that signed in with it.' : message(error);
			if (error instanceof SignInExpired) {
				chat.accountState = null;
				await this.#updateDevices([], initial);
			}
		}
	}

	/** When the active computer disappears, close all of its conversations
	 * before changing the selected device. At startup there is no socket yet. */
	async #updateDevices(found: Device[], initial: boolean) {
		const chat = this.chat;
		if (!chat.pairing || chat.s.disposed) return;
		const previous = chat.pairing.devices.filter((d) => d.via === 'account');
		// Presence changes frequently, but only a change to the device list
		// needs to persist the pairing (which includes its CryptoKeys).
		if (previous.length === found.length && previous.every((d, i) =>
			d.id === found[i].id && d.name === found[i].name && d.pub === found[i].pub
		) && (!chat.pairing.current || chat.device)) return;
		const pairing = chat.computers.snapshot();
		pairing.devices = [...pairing.devices.filter((d) => d.via !== 'account'), ...found];
		const lost = !!pairing.current && !pairing.devices.some((d) => d.id === pairing.current);
		if (lost || !pairing.current) pairing.current = pairing.devices[0]?.id;
		const next = lost && !initial ? chat.hub.replaceDevice() : chat;
		if (next === chat) {
			chat.pairing.devices = pairing.devices;
			chat.pairing.current = pairing.current;
		} else next.pairing = pairing;
		await savePairing(pairing);
		if (next !== chat && !next.s.disposed) {
			next.conversations.loadHistory();
			if (next.device) await next.connect();
		}
	}

	/** Forget the sign-in in this browser (the computers keep it until it
	 * ends; revoke it there to stop it at once). */
	async signOutWallet() {
		const chat = this.chat;
		forgetAccount(chat.relay);
		chat.account = null;
		chat.accountState = null;
		chat.upgrade = '';
		await this.#updateDevices([], false);
	}

	/** The computer's owner and the browsers it let in (`_webacp/account`). */
	async accountList(): Promise<{ owner: string | null; grants: Grant[] }> {
		await this.chat.connection.waitOnline();
		return this.chat.conn!.request('_webacp/account');
	}

	/** Revoke one browser on this computer, and at the relay for the others. */
	async revokeBrowser(key: string) {
		const chat = this.chat;
		const answer = await chat.conn!.request('_webacp/account/revoke', { key });
		if (chat.account) await revokeAtRelay(chat.relay, chat.account, { key });
		return answer as { grants: Grant[] };
	}

	/** Every browser signed in before now stops counting (a lost phone),
	 * this one too: sign in again afterwards. */
	async revokeEveryBrowser() {
		const chat = this.chat;
		const before = Date.now();
		if (chat.status === 'online') await chat.conn!.request('_webacp/account/revoke', { before }).catch(() => {});
		if (chat.account) await revokeAtRelay(chat.relay, chat.account, { before });
		await this.signOutWallet();
		chat.accountNote = 'Every browser signed in until now is shut out, this one too. Sign in again to go on here.';
	}

	/** After paying on sub3: try the computer again. */
	async retryAfterUpgrade() {
		this.chat.upgrade = '';
		await this.refreshAccount();
		await this.chat.connect();
	}
}
