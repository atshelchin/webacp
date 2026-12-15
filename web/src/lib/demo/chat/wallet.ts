// ---- Wallet sign-in (account.ts, PROTOCOL.md §2.8) -----------------------
// Signing in with the wallet: the computers that signed in with it join the
// list, the free week or membership, the browsers a computer lets in through
// it and revoking them.

import { newPairing } from '../../../../../clients/ts/pairing.ts';
import { accountDevices, forgetAccount, revokeAtRelay, saveAccount, signIn, SignInExpired, usable } from '../../account.ts';
import { savePairing } from '../../pairing.ts';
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
		chat.signingIn = true;
		chat.accountNote = '';
		try {
			if (!chat.pairing) {
				chat.pairing = await newPairing(chat.relay);
				await savePairing(chat.computers.snapshot());
			}
			const account = await signIn(chat.pairing.key);
			saveAccount(chat.relay, account);
			chat.account = account;
			chat.upgrade = '';
			const had = chat.device;
			await this.refreshAccount();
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
	async refreshAccount() {
		const chat = this.chat;
		if (!chat.pairing || !chat.account) return;
		if (!usable(chat.account, chat.pairing.key)) {
			chat.accountNote = 'Your wallet sign-in has ended: sign in again to reach the computers that signed in with it.';
			this.#dropAccountDevices();
			return;
		}
		try {
			const { devices, account } = await accountDevices(chat.relay, chat.account);
			chat.accountState = account;
			const paired = chat.pairing.devices.filter((d) => d.via !== 'account');
			const found = devices
				.filter((d) => !paired.some((p) => p.id === d.id))
				.map((d) => ({ id: d.id, name: d.name || undefined, pub: d.pub, via: 'account' as const }));
			for (const d of devices) chat.online[d.id] = d.online;
			chat.pairing.devices = [...paired, ...found];
			if (!chat.pairing.devices.some((d) => d.id === chat.pairing!.current)) chat.pairing.current = chat.pairing.devices[0]?.id;
			await savePairing(chat.computers.snapshot());
		} catch (error) {
			chat.accountNote =
				error instanceof SignInExpired ? 'Your wallet sign-in has ended: sign in again to reach the computers that signed in with it.' : message(error);
		}
	}

	#dropAccountDevices() {
		const chat = this.chat;
		if (!chat.pairing) return;
		chat.pairing.devices = chat.pairing.devices.filter((d) => d.via !== 'account');
		if (!chat.pairing.devices.some((d) => d.id === chat.pairing!.current)) chat.pairing.current = chat.pairing.devices[0]?.id;
		savePairing(chat.computers.snapshot());
	}

	/** Forget the sign-in in this browser (the computers keep it until it
	 * ends; revoke it there to stop it at once). */
	async signOutWallet() {
		const chat = this.chat;
		forgetAccount(chat.relay);
		chat.account = null;
		chat.accountState = null;
		chat.upgrade = '';
		const wasCurrent = chat.device?.via === 'account';
		this.#dropAccountDevices();
		if (wasCurrent) {
			chat.conn?.close();
			chat.conn = null;
			chat.info = null;
			chat.lifecycle.resetSession();
			chat.status = 'closed';
			chat.conversations.loadHistory();
			if (chat.device) await chat.connect();
		}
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
