// Settings, in a dialog: appearance, language, the voice that reads replies,
// notifications, scheduled tasks, what the agent may use in this page, allowed widget domains,
// recent activity, and (advanced) the relay and forgetting this computer.
import { t } from '../i18n/i18n.ts';
import type { AppearanceMode } from '../styles/theme.ts';
import { listAllowedDomains, onAllowedDomainsChange, revokeDomain } from '../widget/consent.ts';
import type { Ctx, LanguagePref } from './context.ts';
import { Scope, gButton, h, modal } from './dom.ts';
import { tasksSection } from './tasks.ts';
import { voiceSettings } from './voice-settings.ts';
import { computerSpeechSettings } from './computer-speech-settings.ts';
import { PAUSE_CHOICES } from '../chat/voice-base.ts';
import { computerVoice as deviceVoice, readsAloudWith } from '../chat/device-voice.ts';
import '../i18n/i18n-more.ts';

let open: ReturnType<typeof modal> | null = null;

export function openSettings(ctx: Ctx): void {
	if (open) return;
	const { s, hub } = ctx;
	const scope = new Scope();
	const m = modal(s.settingsTitle, { size: 'md', closeLabel: s.close, cls: 'c-settings', onClose: () => (scope.dispose(), (open = null)) });
	open = m;

	const section = (title: string, ...body: (HTMLElement | string)[]) => h('section', 'c-set', h('h3', 'c-set-title', title), ...body);
	const segmented = <T extends string>(label: string, choices: [T, string][], current: () => T, set: (v: T) => void) => {
		const seg = h('div', 'c-segmented');
		seg.setAttribute('role', 'radiogroup');
		seg.setAttribute('aria-label', label);
		const paint = () => {
			for (const b of seg.children) {
				const on = (b as HTMLElement).dataset.value === current();
				b.setAttribute('aria-checked', String(on));
				(b as HTMLElement).tabIndex = on ? 0 : -1;
			}
		};
		for (const [value, words] of choices) {
			const b = h('button', 'c-seg', words);
			b.type = 'button';
			b.dataset.value = value;
			b.setAttribute('role', 'radio');
			b.addEventListener('click', () => (set(value), paint()));
			b.addEventListener('keydown', (e) => {
				if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
				e.preventDefault();
				const i = choices.findIndex(([v]) => v === current());
				const next = choices[(i + (e.key === 'ArrowRight' ? 1 : choices.length - 1)) % choices.length]![0];
				set(next);
				paint();
				(seg.querySelector(`[data-value="${next}"]`) as HTMLElement).focus();
			});
			seg.append(b);
		}
		paint();
		return seg;
	};

	/** A control with its words above it (a radio group already carries them as its name). */
	const labelled = (label: string, control: HTMLElement) => {
		const words = h('span', 'c-field-label', label);
		words.setAttribute('aria-hidden', 'true');
		return h('div', 'c-field', words, control);
	};

	// appearance + language
	const appearance = segmented<AppearanceMode>(
		s.appearance,
		[
			['system', s.system],
			['light', s.light],
			['dark', s.dark],
		],
		() => ctx.appearance.peek(),
		(v) => ctx.setAppearance(v),
	);
	const language = segmented<LanguagePref>(
		s.language,
		[
			['auto', s.langAuto],
			['en', 'English'],
			['zh', '中文'],
		],
		() => ctx.language,
		(v) => v !== ctx.language && ctx.setLanguage(v),
	);

	// voice: this browser's; the computer's is a choice only where it has one (WebACP before 0.7, and 0.10+ with speech installed)
	const voice = h('select', 'g-input g-select c-set-select');
	voice.setAttribute('aria-label', s.readAloudBy);
	const computerVoice = h('option');
	computerVoice.value = 'computer';
	const browserVoice = h('option', '', s.browserVoice);
	browserVoice.value = 'browser';
	voice.append(computerVoice, browserVoice);
	voice.addEventListener('change', () => hub.setVoiceOut(voice.value as 'computer' | 'browser'));
	const voiceRow = h('label', 'c-field', h('span', 'c-field-label', s.readAloudBy), h('span', 'g-field g-field-select c-pick', voice));
	scope.effect(() => {
		const engine = deviceVoice(hub.info.get());
		voiceRow.hidden = !engine;
		if (engine) computerVoice.textContent = t(s.computerVoiceNamed, { engine });
		voice.value = readsAloudWith(hub.info.get(), hub.voiceOut.get(), hub.voiceOutChosen.get());
	});

	// cutting in while the agent speaks: by talking, by a wake word, or only by a tap; and the cue sounds
	const bargeHint = h('p', 'c-set-text');
	const bargeInRow = h('div', 'c-field', labelled(s.voiceCutIn, segmented<'natural' | 'wake' | 'tap'>(
		s.voiceCutIn,
		[
			['natural', s.voiceBargeNatural],
			['wake', s.voiceBargeWake],
			['tap', s.voiceBargeTap],
		],
		() => hub.callCutIn.peek(),
		(v) => hub.setCallCutIn(v),
	)), bargeHint);
	const wake = h('input', 'g-input c-set-input');
	wake.type = 'text';
	wake.maxLength = 120;
	wake.addEventListener('input', () => hub.setCallWakeWord(wake.value));
	const wakeRow = h('label', 'c-field', h('span', 'c-field-label', s.voiceWakeWord), wake);
	scope.effect(() => {
		const mode = hub.callCutIn.get();
		bargeHint.textContent = mode === 'wake' ? s.voiceBargeWakeHint : mode === 'tap' ? s.voiceBargeTapHint : s.voiceBargeNaturalHint;
		wakeRow.hidden = mode !== 'wake';
		if (document.activeElement !== wake) wake.value = hub.callWakeWord.get();
		wake.placeholder = hub.current.get().agentName.get() || s.theAgent;
	});
	const cues = h('input', 'g-switch');
	cues.type = 'checkbox';
	cues.setAttribute('role', 'switch');
	cues.addEventListener('change', () => hub.setCallCues(cues.checked));
	scope.effect(() => void (cues.checked = hub.callCues.get()));
	const cuesRow = h('label', 'c-switch-row', h('span', 'c-switch-words', h('span', 'c-switch-label', s.voiceCues)), cues);

	// this computer: agents, their sign-in and keys, restarting it are managed in the WebACP console
	// (only that page may: PROTOCOL §2.9); an app's page offers the way there.
	const console_ = h('a', 'g-button c-chip-btn', s.manageInConsole);
	console_.href = 'https://webacp.dev/console';
	console_.target = '_blank';
	console_.rel = 'noopener';
	const manageSection = section(s.manageComputer, h('div', 'c-set-row', h('span', 'c-set-text', s.manageComputerText), console_));
	scope.effect(() => void (manageSection.hidden = !hub.device.get()));

	// what the model was given in this conversation (./inspect.ts): a summary here; all of it is read on
	// webacp.dev, which the computer trusts for that (an app's page is itself one of the context's sources)
	const inspect = h('button', 'g-button c-chip-btn', s.inspectOpen);
	inspect.type = 'button';
	inspect.addEventListener('click', () => {
		inspect.disabled = true;
		import('./inspect.ts').then(
			(view) => (m.close(), view.openInspector(ctx)),
			() => ctx.toast(s.lazyFailed, 'error'),
		).finally(() => void (inspect.disabled = false));
	});
	const inspectSection = section(s.inspectEntry, h('div', 'c-set-row', h('span', 'c-set-text', s.inspectEntryText), inspect));
	scope.effect(() => void (inspectSection.hidden = !hub.info.get()?.features?.includes('context')));

	// notifications
	const notify = h('div', 'c-set-row');
	let answer: string | null = null;
	const paintNotify = (on: boolean) => {
		const state = on || answer === 'granted' ? s.notifyStateOn : answer === 'denied' ? s.notifyStateBlocked : answer === 'unsupported' ? s.notifyStateUnsupported : '';
		const turnOn = gButton(s.turnOn, 'secondary', async () => {
			answer = await hub.enableNotifications();
			paintNotify(hub.notifyOn.peek());
		});
		notify.replaceChildren(h('span', 'c-set-text', s.notifyText), state ? h('span', 'c-set-state', state) : turnOn);
	};
	scope.effect(() => paintNotify(hub.notifyOn.get()));

	// agent access: one line ("18 of 20 on"); the switches open under it
	const tools = h('div', 'c-tools');
	const toolsCount = h('span', 'c-set-fold-count');
	scope.effect(() => {
		const list = hub.tools.get();
		toolsCount.textContent = t(s.agentAccessCount, { on: list.filter((x) => x.enabled).length, all: list.length });
		tools.replaceChildren(
			...hub.toolGroups
				.filter((g) => list.some((x) => x.group === g.id))
				.map((g) =>
					h(
						'div',
						'c-tool-group',
						h('h4', 'c-tool-group-title', g.title),
						...list
							.filter((x) => x.group === g.id)
							.map((x) => {
								const sw = h('input', 'g-switch');
								sw.type = 'checkbox';
								sw.setAttribute('role', 'switch');
								sw.checked = x.enabled;
								sw.setAttribute('aria-label', x.label);
								sw.addEventListener('change', () => void hub.setToolEnabled(x.name, sw.checked));
								const row = h('label', 'c-switch-row', h('span', 'c-switch-words', h('span', 'c-switch-label', x.label)), sw);
								// The description is written for the agent (in English): the person sees the tool's name.
								row.title = x.name;
								return row;
							}),
					),
				),
		);
	});

	// allowed widget domains (the widget package keeps the list)
	const domains = h('div', 'c-domains');
	const paintDomains = () => {
		const list = listAllowedDomains();
		if (!list.length) return domains.replaceChildren(h('p', 'c-set-text', s.widgetDomainsNone));
		domains.replaceChildren(
			...list.map((origin) => {
				const revoke = h('button', 'c-link', s.revoke);
				revoke.type = 'button';
				revoke.setAttribute('aria-label', `${s.revoke}: ${origin}`);
				revoke.addEventListener('click', () => revokeDomain(origin));
				return h('div', 'c-domain', h('code', 'c-code', origin), revoke);
			}),
		);
	};
	paintDomains();
	scope.add(onAllowedDomainsChange(paintDomains));

	// activity
	const activity = h('ol', 'c-activity');
	scope.effect(() => {
		const log = hub.toolLog.get();
		if (!log.length) return activity.replaceChildren(h('li', 'c-set-text', s.activityEmpty));
		const time = (at: number) => new Date(at).toLocaleTimeString(ctx.lang === 'zh' ? 'zh-CN' : [], { hour: '2-digit', minute: '2-digit' });
		const tools = hub.tools.peek();
		activity.replaceChildren(
			// The engine keeps the newest first: the most recent 30.
			...log.slice(0, 30).map((e) => {
				const tool = tools.find((x) => x.name === e.name);
				const what = h('span', 'c-activity-what', tool?.label ?? e.name);
				if (tool) what.title = tool.name;
				return h('li', 'c-activity-row', h('span', 'c-activity-time', time(e.at)), what, h('span', 'c-activity-detail', e.detail));
			}),
		);
	});

	// signed-in browsers (WebACP accounts, §2.8): who may use the computer connected by account
	const browsers = h('div', 'c-browsers');
	const browsersSection = section(s.signedInTitle);
	browsersSection.hidden = true;
	const when = (ms: number) => (ms ? new Date(ms).toLocaleString(ctx.lang === 'zh' ? 'zh-CN' : [], { dateStyle: 'medium', timeStyle: 'short' }) : '');
	const paintBrowsers = async () => {
		const device = hub.device.peek();
		browsersSection.hidden = device?.via !== 'account' && hub.accountView.peek().state !== 'ready';
		if (browsersSection.hidden) return;
		const list = await hub.signedInBrowsers();
		if (scope.disposed) return;
		const computer = device?.label ?? s.yourComputer;
		if (!list) return browsers.replaceChildren(h('p', 'c-set-text', s.signedInUnavailable));
		const rows = list.map((g) => {
			const name = g.label || g.origin;
			const meta = [g.origin !== location.origin ? g.origin : '', t(s.usedAt, { time: when(g.lastUsed) })].filter(Boolean).join(' · ');
			const row = h('div', 'c-browser', h('span', 'c-browser-name', g.self ? `${name} · ${s.thisBrowser}` : name), h('span', 'c-browser-meta', meta));
			if (!g.self) {
				const revoke = h('button', 'c-link', s.revokeBrowser);
				revoke.type = 'button';
				revoke.setAttribute('aria-label', `${s.revokeBrowser}: ${name}`);
				revoke.addEventListener('click', async () => {
					if (!(await ctx.confirm(t(s.revokeConfirm, { label: name }), { ok: s.revokeBrowser, danger: true }))) return;
					await hub.revokeBrowser(g.key).catch((e) => ctx.toast(e instanceof Error ? e.message : String(e), 'error'));
					void paintBrowsers();
				});
				row.append(revoke);
			}
			return row;
		});
		const others = list.filter((g) => !g.self).length;
		const all = gButton(s.revokeOthers, 'secondary', async () => {
			const n = await hub.revokeOtherBrowsers();
			ctx.toast(t(s.revokedOthers, { n }));
			void paintBrowsers();
		});
		all.disabled = !others;
		browsers.replaceChildren(h('p', 'c-set-text', t(s.signedInNote, { computer })), ...(rows.length ? rows : [h('p', 'c-set-text', s.signedInNone)]), h('div', 'c-set-actions', all));
	};
	browsersSection.append(browsers);
	scope.effect(() => {
		hub.device.get();
		hub.accountView.get();
		void paintBrowsers();
	});

	/** What loads apart from this dialog and has a place in it. */
	const parts: Promise<unknown>[] = [];

	// keys for programs (./programs.ts, a chunk of its own): absent when the app turned them off
	let programsSection: HTMLElement | null = null;
	if (ctx.app.chat?.programKeys !== false) {
		const section_ = section(s.programsTitle);
		programsSection = section_;
		section_.hidden = true;
		// Its view and its engine are chunks of their own. The dialog waits for them (below): a
		// section that appeared after the dialog pushed everything under it down by some 70 px, under
		// a pointer already on its way to "Advanced". With the engine loaded first, the summary fills
		// itself in before the next frame.
		parts.push(
			Promise.all([import('./programs.ts'), hub.programKeys().catch(() => null)]).then(
				([p]) => {
					if (scope.disposed) return;
					// After the deadline the reader may already be aiming at Advanced.
					// Keep it in place once the summary's resolved promise fills the section.
					const visible = m.dialog.open && advanced.getBoundingClientRect().top < m.body.getBoundingClientRect().bottom;
					const top = visible ? advanced.offsetTop - m.body.scrollTop : null;
					section_.append(p.programsSummary(ctx, scope));
					section_.hidden = false;
					if (top !== null) queueMicrotask(() => { m.body.scrollTop = advanced.offsetTop - top; });
				},
				() => section_.remove(),
			),
		);
	}

	// scheduled tasks and push (./tasks.ts): shown only on a computer that has them
	const tasksSection_ = section(s.tasksTitle);
	tasksSection_.hidden = true;
	tasksSection_.append(tasksSection(ctx, scope, () => m.close(), (visible) => void (tasksSection_.hidden = !visible)));

	// advanced: a relay only among the app's (agent.relay, agent.relays); none to choose when it has one
	const relay = h('select', 'g-input g-select c-set-select c-relay');
	relay.setAttribute('aria-label', s.relay);
	for (const url of hub.relays) {
		const option = h('option', '', url);
		option.value = url;
		relay.append(option);
	}
	scope.effect(() => {
		relay.value = hub.relay.get();
	});
	relay.addEventListener('change', async () => {
		try {
			await hub.setRelay(relay.value);
		} catch (e) {
			relay.value = hub.relay.peek();
			ctx.toast(t(s.relayFailed, { error: e instanceof Error ? e.message : String(e) }), 'error');
		}
	});
	const relayRow = h('label', 'c-field', h('span', 'c-field-label', s.relay), h('span', 'g-field g-field-select c-pick', relay), h('span', 'c-switch-hint', s.relayHint));
	relayRow.hidden = hub.relays.length < 2;
	const forget = gButton(s.forgetComputer, 'danger', async () => {
		const name = hub.device.peek()?.label ?? s.yourComputer;
		if (!(await ctx.confirm(t(s.forgetConfirm, { name }), { ok: s.forgetComputer, danger: true }))) return;
		await hub.forgetDevice();
		m.close();
	});
	scope.effect(() => {
		forget.hidden = !hub.device.get();
	});
	const advanced = h(
		'details',
		'c-advanced c-set-fold',
		h('summary', '', h('span', 'c-set-title', s.advanced)),
		section(s.widgetDomains, h('p', 'c-set-text', s.widgetDomainsNote), domains),
		section(s.activity, activity),
		...(programsSection ? [programsSection] : []),
		relayRow,
		h('div', 'c-set-actions', forget),
	);
	const access = h(
		'details',
		'c-set-fold',
		h('summary', '', h('span', 'c-set-title', s.agentAccess), toolsCount),
		h('p', 'c-set-text', s.agentAccessNote),
		tools,
	);

	m.body.append(
		section(s.appearance, appearance),
		section(s.language, language),
		section(
			s.voiceTitle,
			voiceRow,
			labelled(s.voiceSendBy, segmented<'auto' | 'tap'>(
				s.voiceSendBy,
				[
					['auto', s.voiceSendAuto],
					['tap', s.voiceSendTap],
				],
				() => hub.voiceSend.peek(),
				(v) => hub.setVoiceSend(v),
			)),
			labelled(s.voicePauseBy, segmented<string>(
				s.voicePauseBy,
				PAUSE_CHOICES.map((n) => [String(n), t(s.voicePauseSeconds, { n })] as [string, string]),
				() => String(hub.voicePause.peek()),
				(v) => hub.setVoicePause(Number(v)),
			)),
			bargeInRow,
			wakeRow,
			cuesRow,
			...voiceSettings(ctx, scope, segmented),
			computerSpeechSettings(ctx, scope),
		),
		section(s.notifications, notify),
		manageSection,
		inspectSection,
		tasksSection_,
		h('section', 'c-set', access),
		browsersSection,
		advanced,
	);
	// Shown complete: once the parts that load apart are in, or after a short while without them
	// (a slow network: they then appear when they come, as before).
	const late = new Promise((resolve) => setTimeout(resolve, 400));
	// Out of the page until then: what finds the dialog in the page finds it open.
	m.dialog.remove();
	void Promise.race([Promise.allSettled(parts), late]).then(() => {
		if (scope.disposed) return;
		document.body.append(m.dialog);
		m.show();
	});
}
