// The site's connection: the shared one (clients/ts/connection.ts) with what
// these pages add: a `connecting` status as soon as it is made, and the
// owner's permission given as `grant` and `label` (always sent: the site
// never assumes a computer remembers its key, docs/PROTOCOL.md §2.8).

import type { AccountGrant } from '../../../clients/ts/accounts.ts';
import { type ConnectionStatus, WebAcpConnection } from '../../../clients/ts/connection.ts';
import { CLOSE_ACCOUNT_REFUSED, type RpcId } from '../../../clients/ts/rpc.ts';

export type DeviceStatus = 'connecting' | ConnectionStatus;

export interface ConnectOptions {
	/** The signed connection URL (clients/ts/pairing.ts `connectUrl`). */
	url: string;
	/** End-to-end encryption (docs/PROTOCOL.md §2.5), which every computer
	 * requires. A page that came in as a wallet sign-in shows the owner's
	 * permission with its offer (§2.8). */
	e2e: { signingKey: CryptoKey; device: string; devicePub: string; grant?: AccountGrant; label?: string };
	/** `closed` comes with the close code and reason when there is one. */
	onStatus: (status: DeviceStatus, detail?: { code: number; reason: string }) => void;
	onRequest: (method: string, params: any, id: RpcId) => Promise<unknown>;
	onNotification: (method: string, params: any) => void;
}

/** The close code of a sign-in the computer would not take. */
export const REFUSED = CLOSE_ACCOUNT_REFUSED;

export class WebAcp extends WebAcpConnection {
	constructor(opts: ConnectOptions) {
		const e2e = opts.e2e;
		super({
			...opts,
			e2e: {
				signingKey: e2e.signingKey,
				device: e2e.device,
				devicePub: e2e.devicePub,
				...(e2e.grant ? { account: { grant: e2e.grant, label: e2e.label ?? '', send: true } } : {})
			}
		});
		// Reported after the constructor returns, so the caller holds the
		// connection by the time its handler runs.
		queueMicrotask(() => this.closed || opts.onStatus('connecting'));
	}
}
