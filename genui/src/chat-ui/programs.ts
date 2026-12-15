// Keys for programs (docs/programs.md), in settings and in a dialog of their own: whether this
// page can make one (or one line saying why not), the form (a name, 30 / 90 / 365 days, what the
// key allows), the secret string shown once (selectable, a copy button, "Done" clears it from
// the page and from memory; closing the dialog does too), and the computer's program keys with
// their dates and a revoke button. A chunk of its own (settings loads it); the engine part is
// src/chat/program-keys.ts. The DOM is built once: effects and answers only patch it, and the
// list's rows are kept by key.
import { t } from '../i18n/i18n.ts';
import type { ProgramKeyErrorCode, ProgramKeyInfo, ProgramKeys, ProgramKeysState } from '../chat/types.ts';
import type { Ctx } from './context.ts';
import { Scope, copyButton, gButton, h, modal, withCode } from './dom.ts';
import '../i18n/i18n-more.ts';

const DAYS = [30, 90, 365] as const;
type Days = (typeof DAYS)[number];
const DAY = 86_400_000;

let open: ReturnType<typeof modal> | null = null;

/** The words for why a key cannot be made now. */
function whyText(ctx: Ctx, state: ProgramKeysState): string {
	const { s } = ctx;
	if (state.can) return '';
	const computer = ctx.hub.device.peek()?.label ?? s.yourComputer;
	const words: Record<typeof state.why, string> = {
		offline: s.programsWhyOffline,
		'signed-out': s.programsWhySignedOut,
		pairing: s.programsWhyPairing,
		'not-owner': s.programsWhyNotOwner,
		'old-device': s.programsWhyOld,
		sub3: s.programsWhySub3,
	};
	return t(words[state.why], { computer });
}

/** Settings' "Programs" section body: a line and the button to the dialog, or one line saying why not. */
export function programsSummary(ctx: Ctx, scope: Scope): HTMLElement {
	const { s, hub } = ctx;
	const root = h('div', 'c-programs-summary');
	const why = withCode('', 'c-set-text c-programs-why');
	const note = h('p', 'c-set-text');
	const manage = gButton(s.programsManage, 'secondary', () => openPrograms(ctx));
	manage.setAttribute('aria-haspopup', 'dialog');
	const actions = h('div', 'c-set-actions', manage);
	root.append(why, note, actions);
	why.hidden = true;
	note.hidden = true;
	actions.hidden = true;
	void hub.programKeys().then((keys) => {
		if (scope.disposed) return;
		if (!keys) return void root.closest('section')?.remove();
		scope.effect(() => {
			const state = keys.state.get();
			const computer = hub.device.get()?.label ?? s.yourComputer;
			why.replaceChildren(withCode(whyText(ctx, state)));
			why.hidden = state.can;
			note.textContent = t(s.programsNote, { computer });
			note.hidden = !state.can;
			actions.hidden = !state.can;
		});
		// Learns the computer's owner (a paired computer may belong to another wallet).
		void keys.list();
	});
	return root;
}

/** The dialog: create, the secret once, the list. */
export function openPrograms(ctx: Ctx): void {
	if (open) return;
	const { s, hub } = ctx;
	const scope = new Scope();
	let keys: ProgramKeys | null = null;
	/** The secret while it is on screen; '' otherwise. Never anywhere else. */
	let secret = '';
	const m = modal(s.programsDialogTitle, {
		size: 'md',
		closeLabel: s.close,
		cls: 'c-programs',
		onClose: () => {
			clearSecret();
			keys?.discard();
			scope.dispose();
			open = null;
		},
	});
	open = m;
	const locale = ctx.lang === 'zh' ? 'zh-CN' : [];
	const date = (ms: number) => new Date(ms).toLocaleDateString(locale, { dateStyle: 'medium' });
	const when = (ms: number) => new Date(ms).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
	const computer = () => hub.device.peek()?.label ?? s.yourComputer;

	// ---- why not
	const why = h('div', 'c-programs-why-row');
	const whyText_ = withCode('', 'c-set-text c-programs-why');
	const retry = gButton(s.programsRetrySub3, 'secondary', () => keys?.retrySub3());
	why.append(whyText_, h('div', 'c-set-actions', retry));
	why.hidden = true;

	// ---- the form
	const form = h('form', 'c-programs-form');
	form.noValidate = true;
	const nameId = `c-prog-name-${Math.random().toString(36).slice(2)}`;
	const nameInput = h('input', 'g-input c-programs-name');
	nameInput.id = nameId;
	nameInput.type = 'text';
	nameInput.autocomplete = 'off';
	nameInput.spellcheck = false;
	nameInput.maxLength = 80;
	nameInput.required = true;
	nameInput.placeholder = s.programsNamePlaceholder;
	const nameLabel = h('label', 'c-field-label', s.programsName);
	nameLabel.htmlFor = nameId;
	const nameHint = h('span', 'c-switch-hint', s.programsNameHint);
	nameHint.id = `${nameId}-hint`;
	nameInput.setAttribute('aria-describedby', nameHint.id);
	const nameField = h('div', 'c-field', nameLabel, nameInput, nameHint);

	let days: Days = 30;
	const seg = h('div', 'c-segmented c-programs-days');
	seg.setAttribute('role', 'radiogroup');
	const daysLabel = h('span', 'c-field-label', s.programsValidity);
	daysLabel.id = `${nameId}-days`;
	seg.setAttribute('aria-labelledby', daysLabel.id);
	const paintDays = () => {
		for (const b of seg.children) {
			const on = Number((b as HTMLElement).dataset.days) === days;
			b.setAttribute('aria-checked', String(on));
			(b as HTMLElement).tabIndex = on ? 0 : -1;
		}
		allows.textContent = t(s.programsAllows, { computer: computer(), date: date(Date.now() + days * DAY) });
	};
	for (const n of DAYS) {
		const b = h('button', 'c-seg', t(s.programsDays, { n }));
		b.type = 'button';
		b.dataset.days = String(n);
		b.setAttribute('role', 'radio');
		b.addEventListener('click', () => ((days = n), paintDays()));
		b.addEventListener('keydown', (e) => {
			if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
			e.preventDefault();
			const i = DAYS.indexOf(days);
			days = DAYS[(i + (e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : DAYS.length - 1)) % DAYS.length]!;
			paintDays();
			(seg.querySelector(`[data-days="${days}"]`) as HTMLElement).focus();
		});
		seg.append(b);
	}
	const daysField = h('div', 'c-field', daysLabel, seg);
	const allows = h('p', 'c-set-text c-programs-allows');
	const create = h('button', 'g-button c-programs-create', s.programsCreate);
	create.type = 'submit';
	const status = h('p', 'c-set-text c-programs-status');
	status.setAttribute('role', 'status');
	status.setAttribute('aria-live', 'polite');
	const problem = h('p', 'c-programs-problem');
	problem.setAttribute('role', 'alert');
	problem.hidden = true;
	form.append(h('p', 'c-set-text', s.programsLead), nameField, daysField, allows, h('div', 'c-set-actions', create), status, problem);
	paintDays();

	// ---- the secret, once
	const shown = h('section', 'c-programs-secret');
	shown.hidden = true;
	const shownTitle = h('h3', 'c-set-title', s.programsSecretTitle);
	shownTitle.id = `${nameId}-secret`;
	shown.setAttribute('aria-labelledby', shownTitle.id);
	const warn = h('p', 'c-programs-warn', s.programsSecretWarn);
	warn.setAttribute('role', 'alert');
	const area = h('textarea', 'g-input c-programs-key');
	area.readOnly = true;
	area.rows = 4;
	area.spellcheck = false;
	area.setAttribute('autocomplete', 'off');
	area.setAttribute('aria-label', s.programsSecretLabel);
	area.addEventListener('focus', () => area.select());
	const copy = copyButton(() => area.value, { copy: s.copy, copied: s.copied }, true, 'g-button c-programs-copy');
	copy.dataset.variant = 'secondary';
	const done = gButton(s.programsDone, 'primary', () => {
		clearSecret();
		nameInput.focus();
	});
	done.classList.add('c-programs-done');
	shown.append(shownTitle, warn, area, h('div', 'c-set-actions', copy, done));

	function clearSecret() {
		secret = '';
		area.value = '';
		shown.hidden = true;
		form.hidden = !(keys?.state.peek().can ?? false);
	}

	// ---- the list
	const listTitle = h('h3', 'c-set-title');
	const list = h('ul', 'c-programs-list');
	list.setAttribute('aria-labelledby', (listTitle.id = `${nameId}-list`));
	const listNote = h('p', 'c-set-text c-programs-none');
	const rows = new Map<string, { li: HTMLElement; name: HTMLElement; meta: HTMLElement; button: HTMLButtonElement; item: ProgramKeyInfo }>();
	const listSection = h('section', 'c-set c-programs-keys', listTitle, listNote, list);

	const describe = (k: ProgramKeyInfo, now: number) => {
		const parts: string[] = [];
		if (k.origin && typeof location !== 'undefined' && k.origin !== location.origin) parts.push(t(s.programsFor, { origin: k.origin }));
		parts.push(t(s.programsCreated, { date: date(k.issued) }));
		const left = k.expires - now;
		if (left <= 0) parts.push(t(s.programsExpired, { date: date(k.expires) }));
		else if (left < 7 * DAY) parts.push(t(s.programsExpiresIn, { n: Math.max(1, Math.ceil(left / DAY)) }));
		else parts.push(t(s.programsExpires, { date: date(k.expires) }));
		parts.push(k.lastUsed ? t(s.programsLastUsed, { time: when(k.lastUsed) }) : s.programsNeverUsed);
		return parts.join(' · ');
	};

	const paintList = (items: ProgramKeyInfo[] | null) => {
		listTitle.textContent = t(s.programsListTitle, { computer: computer() });
		if (!items) {
			listNote.textContent = s.programsListUnavailable;
			listNote.hidden = false;
			return;
		}
		listNote.textContent = s.programsNone;
		listNote.hidden = items.length > 0;
		const now = Date.now();
		const ordered = [...items].sort((a, b) => b.issued - a.issued);
		for (const [key, row] of rows) if (!ordered.some((k) => k.key === key)) (row.li.remove(), rows.delete(key));
		ordered.forEach((k, i) => {
			let row = rows.get(k.key);
			if (!row) {
				const name = h('span', 'c-browser-name');
				const meta = h('span', 'c-browser-meta');
				const button = h('button', 'c-link');
				button.type = 'button';
				const li = h('li', 'c-browser c-programs-row', name, meta, button);
				li.dataset.key = k.key;
				const made = { li, name, meta, button, item: k };
				button.addEventListener('click', () => void revoke(made.item));
				rows.set(k.key, (row = made));
			}
			row.item = k;
			const expired = k.expires <= now;
			row.name.textContent = k.name || s.programsUnnamed;
			row.meta.textContent = describe(k, now);
			row.li.toggleAttribute('data-expired', expired);
			const verb = expired ? s.programsRemove : s.programsRevoke;
			row.button.textContent = verb;
			row.button.setAttribute('aria-label', `${verb}: ${k.name || s.programsUnnamed}`);
			if (list.children[i] !== row.li) list.insertBefore(row.li, list.children[i] ?? null);
		});
	};

	let listing = 0;
	const refresh = async () => {
		if (!keys) return;
		const run = ++listing;
		const items = await keys.list();
		if (run !== listing || scope.disposed) return;
		paintList(items);
	};

	async function revoke(k: ProgramKeyInfo) {
		if (!keys) return;
		const expired = k.expires <= Date.now();
		const name = k.name || s.programsUnnamed;
		const ok = await ctx.confirm(t(expired ? s.programsRemoveConfirm : s.programsRevokeConfirm, { name }), { ok: expired ? s.programsRemove : s.programsRevoke, danger: true });
		if (!ok || scope.disposed) return;
		try {
			await keys.revoke(k.key);
			ctx.toast(t(s.programsRevoked, { name }));
		} catch (error) {
			ctx.toast(errorText((error as { code?: ProgramKeyErrorCode }).code ?? 'failed', ''), 'error');
		}
		await refresh();
	}

	const errorText = (code: ProgramKeyErrorCode, detail: string): string => {
		const words: Record<ProgramKeyErrorCode, string> = {
			'not-allowed': keys ? whyText(ctx, keys.state.peek()) : s.programsErrFailed,
			name: s.programsErrName,
			days: s.programsErrFailed,
			blocked: s.programsErrBlocked,
			cancelled: s.programsErrCancelled,
			sub3: s.programsErrSub3,
			wallet: s.programsErrWallet,
			refused: s.programsErrRefused,
			offline: s.programsErrOffline,
			failed: s.programsErrFailed,
		};
		return t(words[code] ?? s.programsErrFailed, { reason: detail || '' }).trim();
	};

	let creating = false;
	form.addEventListener('submit', (e) => {
		e.preventDefault();
		if (!keys || creating) return;
		problem.hidden = true;
		const name = nameInput.value;
		if (!name.trim()) {
			problem.textContent = s.programsErrName;
			problem.hidden = false;
			nameInput.setAttribute('aria-invalid', 'true');
			nameInput.focus();
			return;
		}
		nameInput.removeAttribute('aria-invalid');
		creating = true;
		create.disabled = true;
		create.setAttribute('aria-busy', 'true');
		status.textContent = s.programsCreating;
		// Called in the click's task: sub3's popup opens before anything is awaited.
		const made = keys.create(name, days);
		made.then(
			(text) => {
				if (scope.disposed) return;
				secret = text;
				area.value = secret;
				form.hidden = true;
				shown.hidden = false;
				nameInput.value = '';
				status.textContent = '';
				area.focus();
				void refresh();
			},
			(error: { code?: ProgramKeyErrorCode; detail?: string }) => {
				if (scope.disposed) return;
				status.textContent = '';
				problem.textContent = errorText(error?.code ?? 'failed', error?.detail ?? '');
				problem.hidden = false;
			},
		).finally(() => {
			creating = false;
			create.disabled = false;
			create.removeAttribute('aria-busy');
		});
	});

	form.hidden = true;
	m.body.append(why, form, shown, listSection);
	m.show();

	void hub.programKeys().then(
		(k) => {
			if (scope.disposed) return;
			if (!k) return m.close();
			keys = k;
			void k.prepare().catch(() => {});
			scope.effect(() => {
				const state = k.state.get();
				hub.device.get();
				whyText_.replaceChildren(withCode(whyText(ctx, state)));
				why.hidden = state.can;
				retry.hidden = state.can || state.why !== 'sub3';
				if (!secret) form.hidden = !state.can;
				paintDays();
			});
			scope.effect(() => {
				k.changed.get();
				hub.current.get().status.get();
				void refresh();
			});
			nameInput.focus();
		},
		() => {
			if (!scope.disposed) ctx.toast(s.lazyFailed, 'error');
			m.close();
		},
	);
}
