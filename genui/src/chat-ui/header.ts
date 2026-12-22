// One quiet line over the conversation: the sidebar toggle (when it is
// collapsed or on phones), the agent picker, the connection status in words,
// and the encryption badge. On phones the status shows as a dot unless it is
// something other than "Online".
import type { Indicator } from '../chat/types.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { signal } from '../signal.ts';
import { type MenuEntry, Scope, type View, h, icon, iconButton, menuButton } from './dom.ts';

/** Connecting this long without success: the status says so and becomes a Retry. */
const SLOW_MS = 8000;

export interface HeaderOptions {
	toggleSidebar(): void;
	newChat(): void;
	/** The person picked an agent the computer does not have. */
	install(agentId: string): void;
}

export function statusWords(ctx: Ctx, indicator: Indicator, agent: string): { text: string; tone: 'ok' | 'wait' | 'warn' | 'error' | 'off' } {
	const { s } = ctx;
	switch (indicator) {
		case 'ready':
		case 'working':
		case 'waiting':
			return { text: s.statOnline, tone: 'ok' };
		case 'starting':
			return { text: t(s.statStarting, { agent }), tone: 'wait' };
		case 'resuming':
			return { text: t(s.statResuming, { agent }), tone: 'wait' };
		case 'updating':
			return { text: s.statUpdating, tone: 'wait' };
		case 'connecting':
			return { text: s.statConnecting, tone: 'wait' };
		case 'reconnecting':
			return { text: s.statReconnecting, tone: 'wait' };
		case 'offline':
			return { text: s.statOffline, tone: 'warn' };
		case 'closed':
			return { text: s.statClosed, tone: 'error' };
		default:
			return { text: s.statUnpaired, tone: 'off' };
	}
}

export function createHeader(ctx: Ctx, o: HeaderOptions): View {
	const { s, hub } = ctx;
	const scope = new Scope();
	const el = h('header', 'c-header');
	const toggle = iconButton('panel-left', s.toggleSidebar, o.toggleSidebar, 'c-icon-btn c-header-toggle');
	const newChat = iconButton('message-square-plus', s.newChat, o.newChat, 'c-icon-btn c-header-new');
	const agentButton = h('button', 'c-agent-pick');
	agentButton.type = 'button';
	const agentName = h('span', 'c-agent-name');
	agentButton.append(agentName, icon('chevron-down', { size: 15 }));
	agentButton.setAttribute('aria-label', s.agentChoose);
	menuButton(agentButton, () => agentEntries(), { label: s.agentLabel });
	const spacer = h('div', 'c-spacer');
	const status = h('button', 'c-status');
	status.type = 'button';
	const dot = h('span', 'c-dot');
	const statusText = h('span', 'c-status-text');
	status.append(dot, statusText);
	const lock = h('span', 'c-lock');
	// Before the first computer there is no sidebar (app.ts `data-first`): settings (the language) are here.
	const settings = iconButton('settings', s.settings, () => ctx.openSettings(settings), 'c-icon-btn c-header-settings');
	ctx.warm(settings, 'settings');
	// Several browsers on this agent (the unreleased `terminals` patch, §3.13): a quiet count, the labels on hover.
	const others = h('span', 'c-terminals');
	others.hidden = true;
	others.setAttribute('role', 'status');
	el.append(toggle, newChat, agentButton, spacer, others, status, lock, settings);

	function agentEntries(): MenuEntry[] {
		const c = hub.current.peek();
		const agents = hub.info.peek()?.agents ?? [];
		if (!agents.length) return [{ note: true, label: s.loadingAgents }];
		return agents.map((a) => ({
			label: a.name,
			hint: a.available ? undefined : s.notInstalled,
			checked: a.id === c.agentId.peek(),
			run: () => (a.available ? void c.setAgent(a.id) : o.install(a.id)),
		}));
	}

	// Still connecting after a while (per conversation and indicator): say so, offer Retry.
	const slow = signal(false);
	scope.effect(() => {
		const indicator = hub.current.get().indicator.get();
		slow.set(false);
		if (indicator !== 'connecting' && indicator !== 'reconnecting') return;
		const timer = setTimeout(() => slow.set(true), SLOW_MS);
		return () => clearTimeout(timer);
	});

	scope.effect(() => {
		const c = hub.current.get();
		const paired = !!hub.device.get() && !hub.pairing.get().adding;
		agentButton.hidden = !paired;
		const name = c.agentName.get() || c.agent.get()?.name || hub.agentNameOf(c.agentId.get());
		agentName.textContent = name || s.agentLabel;
		agentButton.disabled = !hub.info.get() || (c.phase.get() === 'starting' && !c.warming.get());
		const indicator = c.indicator.get();
		const late = slow.get();
		const computer = hub.device.get()?.label ?? s.yourComputer;
		const words = late ? { text: t(s.statSlow, { computer }), tone: 'warn' as const } : statusWords(ctx, indicator, name || s.theAgent);
		dot.dataset.tone = words.tone;
		statusText.textContent = words.text;
		status.dataset.tone = words.tone;
		// Before the pairing is read nothing is known yet (a moment); then never silent.
		status.hidden = indicator === 'unpaired' || !hub.ready.get();
		status.title = indicator === 'closed' || late ? `${words.text} · ${s.reconnect}` : t(s.statusOf, { name: computer });
		status.setAttribute('aria-label', status.title === words.text ? words.text : `${words.text}. ${status.title}`);
		status.setAttribute('aria-live', 'polite');
		status.disabled = indicator !== 'closed' && !late;
		const online = c.status.get() === 'online';
		const encrypted = c.encrypted.get();
		lock.hidden = !online;
		lock.dataset.on = String(encrypted);
		lock.replaceChildren(icon(encrypted ? 'lock' : 'lock-open', { size: 13 }), h('span', 'c-lock-text', encrypted ? s.encrypted : s.notEncrypted));
		lock.title = encrypted ? s.encryptedHint : s.notEncryptedHint;
		lock.setAttribute('role', 'img');
		lock.setAttribute('aria-label', `${encrypted ? s.encrypted : s.notEncrypted}. ${lock.title}`);
	});
	status.addEventListener('click', () => hub.current.peek().reconnect(slow.peek()));
	scope.effect(() => {
		const list = hub.current.get().terminals.get();
		others.hidden = list.length < 2;
		if (others.hidden) return;
		const words = t(s.terminalsTitle, { list: list.map((x) => (x.me ? t(s.terminalThis, { label: x.label || s.thisBrowser }) : x.label || '?')).join(', ') });
		others.replaceChildren(icon('monitor', { size: 14 }), h('span', 'c-terminals-n', t(s.terminalsCount, { n: list.length })));
		others.title = words;
		others.setAttribute('aria-label', words);
	});

	return { el, dispose: () => scope.dispose() };
}
