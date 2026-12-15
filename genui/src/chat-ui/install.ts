// The card shown when the person picks an agent the computer does not have:
// its name, the install command with Copy, a note, its site, "I installed it"
// (asks the computer again and switches to it when it is there) and Dismiss.
// Built once per agent and patched: the device's presence refreshes every few
// seconds and must not replace the buttons under the pointer.
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { Scope, type View, copyButton, h, icon, iconButton, withCode } from './dom.ts';
import '../i18n/i18n-more.ts';

export function createInstallCard(ctx: Ctx, agentId: string, dismiss: () => void): View {
	const { s, hub } = ctx;
	const scope = new Scope();
	const guide = hub.installGuide(agentId);
	const title = h('strong', 'c-install-title');
	const text = h('div', 'c-banner-text', title);
	const run = h('div', 'c-banner-note');
	if (guide.command) {
		text.append(run, h('div', 'c-cmd-row', h('code', 'c-cmd-text', guide.command), copyButton(() => guide.command!, { copy: s.copy, copied: s.copied }, true, 'c-chip-btn')));
	}
	if (guide.note) text.append(withCode(guide.note, 'c-banner-note'));
	const state = h('div', 'c-install-state');
	state.setAttribute('role', 'status');
	state.hidden = true;
	text.append(state);
	const acts = h('div', 'c-banner-acts');
	if (guide.site && /^https:\/\//.test(guide.site)) {
		const a = h('a', 'c-link', h('span', '', s.installSite), icon('arrow-up-right', { size: 14 }));
		a.href = guide.site;
		a.target = '_blank';
		a.rel = 'noopener noreferrer';
		acts.append(a);
	}
	const done = h('button', 'c-link c-install-done', s.installDone);
	done.type = 'button';
	done.addEventListener('click', async () => {
		done.disabled = true;
		state.hidden = false;
		state.textContent = s.installChecking;
		try {
			await hub.current.peek().refreshAgents();
		} catch {
			// the check below says what is known
		}
		if (scope.disposed) return;
		done.disabled = false;
		const agent = hub.info.peek()?.agents.find((a) => a.id === agentId);
		if (agent?.available) {
			dismiss();
			void hub.current.peek().setAgent(agentId);
			return;
		}
		state.textContent = t(s.installStill, { agent: agent?.name ?? agentId, computer: computer() });
	});
	acts.append(done, iconButton('x', s.dismiss, dismiss, 'c-icon-btn c-small'));
	const el = h('div', 'c-banner c-install', icon('package', { size: 16 }), text, acts);
	const computer = () => hub.info.peek()?.name ?? hub.device.peek()?.label ?? s.yourComputer;
	scope.effect(() => {
		const info = hub.info.get();
		const name = info?.agents.find((a) => a.id === agentId)?.name ?? agentId;
		const words = t(s.installMissing, { agent: name });
		if (title.textContent !== words) title.textContent = words;
		const where = t(s.installRun, { computer: info?.name ?? s.yourComputer });
		if (run.textContent !== where) run.textContent = where;
	});
	return { el, dispose: () => scope.dispose() };
}
