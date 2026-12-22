// Pairing, in the main area: when no computer is paired, and for "Add a
// computer". Connect → a code and the install command for the person's OS
// (macOS / Linux, Windows) with Copy → waiting → approved (the check code then
// shows as a banner, see app.ts). Or scan the QR code of `webacp link`.
//
// Signed in (WebACP accounts, §2.8): "Your computers" comes first, the computers signed
// in to WebACP with the same wallet, used without any code; pairing stays one click away
// ("Add a computer another way"), and is all there is when the relay cannot do accounts.
import { REPOSITORY } from '../../../clients/ts/install.ts';
import { openScanner, scannerAvailable } from '../scan/scan.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { Scope, type View, copyButton, gButton, h, icon, spinner, touchDevice, withCode } from './dom.ts';
import { signal } from '../signal.ts';
import '../i18n/i18n-more.ts';

/** On a phone the command is for another machine: the system's share sheet (AirDrop, Messages, mail) sends it there. */
function shareButton(command: string, label: string): HTMLElement[] {
	if (!touchDevice() || typeof navigator.share !== 'function') return [];
	const b = h('button', 'c-chip-btn', icon('upload', { size: 14 }), h('span', 'c-label', label));
	b.type = 'button';
	b.addEventListener('click', () => void navigator.share({ text: command }).catch(() => {}));
	return [b];
}

/** The app's own logo, as large as the mark it stands in for. */
function appMark(src: string): HTMLElement {
	const img = h('img', 'c-pair-logo');
	img.src = src;
	img.alt = '';
	return img;
}

export function createPairing(ctx: Ctx): View {
	const { s, hub } = ctx;
	const scope = new Scope();
	const el = h('div', 'c-pairing');
	const card = h('div', 'c-pair-card');
	const owned = h('section', 'c-owned');
	owned.setAttribute('aria-label', s.computersTitle);
	el.append(owned, card);
	/** Signed in with accounts at hand: the code flow waits behind "Add a computer another way". */
	const another = signal(false);
	const byAccount = () => {
		const v = hub.accountView.get().state;
		return v !== 'off' && v !== 'mismatch' && v !== 'unsupported';
	};

	// The computers of the signed-in wallet (rebuilt only when what it shows changes: never under the pointer for nothing).
	let shown = '';
	scope.effect(() => {
		const view = hub.accountView.get();
		const list = hub.devices.get().filter((d) => d.via === 'account');
		const on = byAccount();
		const key = JSON.stringify([on, view, list]);
		if (key === shown) return;
		shown = key;
		owned.hidden = !on;
		if (!on) return owned.replaceChildren();
		const parts: HTMLElement[] = [h('div', 'c-pair-mark', icon('laptop', { size: 24 })), h('h1', 'c-pair-title', s.computersTitle), h('p', 'c-pair-lead', s.computersLead)];
		const webacp = view.webacp;
		if (webacp && !webacp.allowed) {
			const note = h('div', 'c-owned-note', icon('info', { size: 16 }), h('span', '', s.webacpUpgrade));
			note.setAttribute('role', 'status');
			if (webacp.upgrade) {
				const a = h('a', 'c-link', s.webacpUpgradeLink);
				a.href = webacp.upgrade;
				a.target = '_blank';
				a.rel = 'noopener noreferrer';
				note.append(a);
			}
			parts.push(note);
		}
		if (view.needsGrant) {
			const go = gButton(s.signInAgain, 'primary', () => hub.accountSignIn());
			go.classList.add('c-owned-grant');
			parts.push(h('p', 'c-pair-hint', s.accountNeedsGrant), go);
		}
		if (view.state === 'loading' && !list.length) parts.push(h('div', 'c-pair-wait', spinner(), h('span', '', s.computersLoading)));
		else if ((view.state === 'refused' || view.state === 'error') && !list.length) parts.push(h('p', 'c-pair-note', t(s.accountError, { reason: view.reason ?? '' })));
		else if (view.state === 'revoked') parts.push(h('p', 'c-pair-note', s.accountRevoked));
		else if (!list.length) parts.push(h('p', 'c-owned-none', s.computersNone), h('p', 'c-pair-hint', withCode(s.computersNoneHint)));
		if (list.length) {
			const rows = h('ul', 'c-owned-list');
			for (const d of list) {
				const state = d.online === false ? s.ownedOffline : d.online ? s.ownedOnline : '';
				const dot = h('span', 'c-dot');
				dot.dataset.tone = d.online ? 'ok' : 'off';
				const act = d.current
					? h('span', 'c-owned-current', s.computerInUse)
					: gButton(s.computerConnect, 'secondary', () => {
							hub.cancelPairing();
							void hub.selectDevice(d.id);
						});
				const row = h('li', 'c-owned-row', icon('laptop', { size: 18 }), h('span', 'c-owned-name', d.label), dot, h('span', 'c-owned-state', state), act);
				row.dataset.device = d.id;
				rows.append(row);
			}
			parts.push(rows);
		}
		if (webacp?.allowed && webacp.member !== true && webacp.trialEnds && webacp.trialEnds > Date.now()) {
			const days = Math.ceil((webacp.trialEnds - Date.now()) / 86_400_000);
			parts.push(h('p', 'c-pair-hint', t(s.webacpTrial, { days: ctx.lang === 'zh' ? `${days} 天` : `${days} day${days === 1 ? '' : 's'}` })));
		}
		owned.replaceChildren(...parts);
	});
	let os: 'unix' | 'windows' = /Windows/i.test(navigator.userAgent) ? 'windows' : 'unix';

	async function scan() {
		const r = await openScanner({ kinds: ['qr'], title: s.pairScan });
		if (r?.kind === 'qr' && !hub.join(r.text)) ctx.toast(s.pairNotInvite, 'error');
	}

	scope.effect(() => {
		const p = hub.pairing.get();
		const adding = p.adding || !!hub.device.get();
		// Signed in: the code flow is "another way" (shown at once while a code is in play).
		if (byAccount() && !another.get() && p.state === 'idle' && !p.joining) {
			const other = h('button', 'c-link c-pair-another', s.addAnotherWay);
			other.type = 'button';
			other.addEventListener('click', () => another.set(true));
			const parts: HTMLElement[] = [other];
			const mismatch = hub.accountView.get();
			if (mismatch.reason && mismatch.state === 'mismatch') parts.push(h('p', 'c-pair-hint', mismatch.reason));
			if (adding) {
				const cancel = h('button', 'c-link c-pair-cancel', s.cancel);
				cancel.type = 'button';
				cancel.addEventListener('click', () => hub.cancelPairing());
				parts.push(cancel);
			}
			card.classList.add('c-pair-quiet');
			card.replaceChildren(...parts);
			return;
		}
		card.classList.remove('c-pair-quiet');
		// The first computer: the app's own page, with its mark; another one: about the computer.
		const app = ctx.app.brand;
		const parts: HTMLElement[] = [
			!adding && app.logo ? appMark(app.logo) : h('div', 'c-pair-mark', icon('laptop', { size: 24 })),
			h('h1', 'c-pair-title', adding ? s.pairTitleAdd : t(s.pairTitle, { app: app.name })),
		];
		// Once there is a line to paste, only what helps with it is said.
		if (!(p.state === 'waiting' && (p.commands || p.checkCode))) parts.push(h('p', 'c-pair-lead', s.pairLead));
		const view = hub.accountView.get();
		if ((view.state === 'mismatch' || view.state === 'unsupported') && p.state === 'idle') parts.push(h('p', 'c-pair-hint', view.state === 'unsupported' ? s.accountUnsupported : (view.reason ?? '')));
		// A leftover sign-in from another issuer: one fresh sign-in is the fix (its `needsGrant` is not
		// shown again here: "Your computers" stays hidden while mismatched, so this is the only button for it).
		if (view.state === 'mismatch' && p.state === 'idle') {
			const again = gButton(s.accountSignInAgain, 'secondary', () => hub.accountSignIn());
			again.classList.add('c-owned-grant', 'c-pair-signin');
			parts.push(again);
		}
		if (byAccount() && another.get() && p.state === 'idle') {
			const back = h('button', 'c-link', s.backToComputers);
			back.type = 'button';
			back.addEventListener('click', () => another.set(false));
			parts.push(back);
		}
		if (p.checkCode && p.state === 'waiting') {
			// The pairing check (webacp §2.2): the person compares the six digits on the computer and approves there.
			const digits = h('strong', 'c-pair-digits', p.checkCode.replace(/^(\d{3}) ?(\d{3})$/, '$1 $2'));
			const box = h('div', 'c-pair-check', h('p', 'c-pair-step', s.pairCheck), digits, h('p', 'c-pair-hint', withCode(s.pairCheckHint)));
			box.setAttribute('role', 'status');
			parts.push(box);
		} else if (p.joining && (p.state === 'waiting' || p.state === 'starting')) {
			parts.push(h('div', 'c-pair-wait', h('span', 'c-pulse'), h('span', '', s.pairJoining)), h('p', 'c-pair-hint', s.pairJoiningHint));
		} else if (p.state === 'waiting' && p.commands) {
			const commands = p.commands;
			const tabs = h('div', 'c-tabs');
			tabs.setAttribute('role', 'tablist');
			tabs.setAttribute('aria-label', s.pairOs);
			const panel = h('div', 'c-pair-panel');
			panel.setAttribute('role', 'tabpanel');
			const source = h('a', 'c-link', s.pairSource);
			source.href = REPOSITORY;
			source.target = '_blank';
			source.rel = 'noopener noreferrer';
			const show = () => {
				const command = os === 'unix' ? commands.unix : commands.windows;
				for (const b of tabs.children) b.setAttribute('aria-selected', String((b as HTMLElement).dataset.os === os));
				panel.replaceChildren(
					h('p', 'c-pair-step', ctx.app.chat?.folder === 'project' ? s.pairPasteProject : s.pairPaste),
					h('div', 'c-cmd-row c-cmd-big', h('code', 'c-cmd-text', command), h('div', 'c-cmd-acts', copyButton(() => command, { copy: s.copy, copied: s.copied }, true, 'c-chip-btn'), ...shareButton(command, s.pairShare))),
					h('p', 'c-pair-hint', s.pairWhat, ' ', source),
					h('p', 'c-pair-hint', s.pairHint),
					h('p', 'c-pair-hint', s.pairInstalled, ' ', h('code', 'c-code c-installed', commands.installed)),
				);
			};
			for (const [key, label] of [
				['unix', s.pairUnix],
				['windows', s.pairWindows],
			] as const) {
				const b = h('button', 'c-tab', label);
				b.type = 'button';
				b.dataset.os = key;
				b.setAttribute('role', 'tab');
				b.addEventListener('click', () => ((os = key), show()));
				b.addEventListener('keydown', (e) => {
					if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
					os = os === 'unix' ? 'windows' : 'unix';
					show();
					(tabs.querySelector(`[data-os="${os}"]`) as HTMLElement).focus();
				});
				tabs.append(b);
			}
			show();
			const time = p.expires ? new Date(p.expires).toLocaleTimeString(ctx.lang === 'zh' ? 'zh-CN' : [], { hour: '2-digit', minute: '2-digit' }) : '';
			const wait = h('div', 'c-pair-wait', h('span', 'c-pulse'), h('span', '', t(s.pairWaiting, { code: p.code, time })));
			wait.setAttribute('role', 'status');
			parts.push(tabs, panel, wait);
		} else {
			if (p.note) parts.push(h('p', 'c-pair-note', p.note));
			const go = gButton(p.state === 'starting' ? s.pairPreparing : s.pairConnect, 'primary', () => void hub.beginPairing({ adding }));
			go.classList.add('c-pair-go');
			go.disabled = p.state === 'starting';
			parts.push(go);
			if (scannerAvailable()) {
				const b = h('button', 'c-link c-pair-scan', icon('scan-line', { size: 16 }), h('span', '', s.pairScan));
				b.type = 'button';
				b.addEventListener('click', () => void scan());
				parts.push(b, h('p', 'c-pair-hint', withCode(s.pairScanHint)));
			}
			if (!adding) parts.push(h('p', 'c-pair-foot', s.pairFoot));
		}
		if (adding) {
			const cancel = h('button', 'c-link c-pair-cancel', s.cancel);
			cancel.type = 'button';
			cancel.addEventListener('click', () => hub.cancelPairing());
			parts.push(cancel);
		}
		card.replaceChildren(...parts);
	});

	return { el, dispose: () => scope.dispose() };
}
