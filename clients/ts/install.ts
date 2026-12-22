// The commands a page shows the person to install webacp and pair
// (docs/PROTOCOL.md §2.2).

import { PUBLIC_RELAY, httpBase, pairingCode } from './pairing.ts';

const isLocal = (relay: string) => /^wss?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(relay);

/** This address is also pasted as an argument in sh and PowerShell. */
export function commandRelay(value: string): string {
	if (value.length > 200 || !/^wss?:\/\/(?:[A-Za-z0-9.-]+|\[::1\])(?::\d{1,5})?(?:\/[A-Za-z0-9._~/-]*)?$/.test(value) ||
		!URL.canParse(value) || (value.startsWith('ws:') && !isLocal(value))) {
		throw new Error('Use a wss:// relay address or ws:// on localhost');
	}
	return value.replace(/\/+$/, '');
}

/** Where webacp's source is, to read before running its installer. */
export const REPOSITORY = 'https://github.com/atshelchin/webacp';

/** Where the installers come from: webacp.dev, or a relay on this machine
 * while developing (a relay serves them too). */
export const installBase = (relay: string) => (isLocal(commandRelay(relay)) ? httpBase(relay) : 'https://webacp.dev');

/** Install and pair, for each platform, or pair only (`installed`). A relay
 * other than the public one travels with the command. */
export function installCommands(relay: string, code: string) {
	relay = commandRelay(relay);
	code = pairingCode(code);
	const http = installBase(relay);
	const other = relay !== PUBLIC_RELAY && !isLocal(relay);
	const query = `pair=${encodeURIComponent(code)}${other ? `&relay=${encodeURIComponent(relay)}` : ''}`;
	return {
		unix: `curl -fsSL "${http}/install.sh?${query}" | sh`,
		windows: `irm "${http}/install.ps1?${query}" | iex`,
		installed: relay === PUBLIC_RELAY ? `webacp pair ${code}` : `webacp pair ${code} --relay ${relay}`,
	};
}

/** The commands that update an installed webacp (its settings stay). */
export function updateCommands(relay: string) {
	const http = installBase(relay.replace(/\/+$/, ''));
	return { unix: `curl -fsSL ${http}/install.sh | sh`, windows: `irm ${http}/install.ps1 | iex` };
}
