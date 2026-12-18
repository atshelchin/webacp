// The viewer's own connection to the computer a link names (webacp PROTOCOL.md §2): through this browser's pairing
// with it, or its wallet sign-in (§2.8), whichever this browser has; the computer checks either one itself.
import { accountDevices, loadAccount, saveAccount, signIn, usable } from '#lib/account.ts';
import { browserLabel, upgradeLink as upgradeUrl } from '../../../../clients/ts/accounts.ts';
import { connectUrl, newPairing } from '../../../../clients/ts/pairing.ts';
import { loadPairing, relayFor, savePairing, type Device, type Pairing } from '#lib/pairing.ts';
import { REFUSED, WebAcp } from '#lib/webacp.ts';
import { connectionReader, type Reader } from './link.ts';

export type Reach =
	| { state: 'found'; device: Device; pairing: Pairing }
	/** This browser is not paired with that computer, and not signed in with a wallet it knows. */
	| { state: 'unknown'; signedIn: boolean };

/** Whether this browser can reach `device` on `relay`, and how. */
export async function reach(relay: string, device: string): Promise<Reach> {
	const pairing = await loadPairing(relay);
	const account = loadAccount(relay);
	const signedIn = !!pairing && usable(account, pairing.key);
	if (!pairing) return { state: 'unknown', signedIn: false };
	const paired = pairing.devices.find((d) => d.id === device && d.via !== 'account');
	if (paired) return { state: 'found', device: paired, pairing };
	if (signedIn) {
		const { devices } = await accountDevices(relay, account!);
		const mine = devices.find((d) => d.id === device);
		if (mine) return { state: 'found', device: { id: mine.id, name: mine.name || undefined, pub: mine.pub, via: 'account' }, pairing };
	}
	return { state: 'unknown', signedIn };
}

/** Sign in with a wallet here (sub3.dev); the computers that signed in with the same wallet can then be reached. */
export async function signInHere(relay: string) {
	let pairing = await loadPairing(relay);
	if (!pairing) {
		pairing = await newPairing(relay);
		await savePairing(pairing);
	}
	saveAccount(relay, await signIn(pairing.key));
}

export type Opened = { reader: Reader; close: () => void };

/** Connect; resolves once the computer answers (end-to-end encrypted, as every computer requires), rejects with
 * why it would not. `onWaiting`: the computer is offline for now (it may come back); `onClosed`: the connection
 * ended after it opened. */
export function open(
	relay: string,
	found: Extract<Reach, { state: 'found' }>,
	{ onWaiting, onClosed }: { onWaiting: (why: string) => void; onClosed: (why: string) => void }
): Promise<Opened> {
	const { device, pairing } = found;
	const account = device.via === 'account' ? loadAccount(relay) : null;
	return new Promise((resolve, reject) => {
		let settled = false;
		const fail = (why: string) => {
			if (!settled) {
				settled = true;
				reject(new Error(why));
			} else onClosed(why);
		};
		(async () => {
			if (!device.pub) return fail(`${device.name ?? 'This computer'} was paired before pages kept its key: pair it again in the demo`);
			const conn: WebAcp = new WebAcp({
				url: await connectUrl(relayFor(pairing, device), device.id, account?.token),
				e2e: { signingKey: pairing.keys.privateKey, device: device.id, devicePub: device.pub, ...(account ? { grant: account.grant, label: `${browserLabel()} (files)` } : {}) },
				onStatus: (status, detail) => {
					if (status === 'online' && !settled) {
						settled = true;
						resolve({ reader: connectionReader(device.id, (m, p) => conn.request(m, p)), close: () => conn.close() });
					} else if (status === 'offline') {
						if (settled) onClosed(`${device.name ?? 'The computer'} went offline`);
						else onWaiting(`${device.name ?? 'The computer'} is offline: waiting for it…`);
					}
					else if (status === 'closed' && detail?.code !== 1000) {
						const reason = detail?.reason ?? '';
						if (reason.startsWith('upgrade_required: sign_in:')) fail(`This computer's free week is over: run \`webacp login\` on it, then become a member at ${upgradeUrl(reason) || 'sub3.dev'}`);
						else if (reason.startsWith('upgrade_required')) fail(`The free week is over: become a member at ${upgradeUrl(reason) || 'sub3.dev'}`);
						else if (detail?.code === REFUSED || detail?.code === 4003 || detail?.code === 4001) fail(reason || 'The computer would not let this browser in');
						else fail(reason || 'The connection closed');
					}
				},
				onRequest: async () => {
					throw new Error('The file viewer answers nothing');
				},
				onNotification: () => {}
			});
		})().catch((error) => fail(error instanceof Error ? error.message : String(error)));
	});
}
