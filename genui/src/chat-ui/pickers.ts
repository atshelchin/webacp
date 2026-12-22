// The conversation's options: folder, model, thinking effort, permission mode.
// They are not in the composer's bar: on wide screens they sit in the popover
// behind its options button (options.ts), on phones in the bottom sheet behind
// "+" (sheet.ts); both show `optionRows` (same rows, order and labels).
//
// The Folder row opens the folder picker and share tree (folders.ts) instead of
// a list of choices.
import { modeDescription, modeLabel, optionValueLabel } from '../../../clients/ts/agent-words.ts';
import type { ConfigChoice, Conversation } from '../chat/types.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import type { IconName, MenuEntry } from './dom.ts';
import { openFolderPicker } from './surfaces.ts';

/** The folder's words: "App data", or the folder's last part. */
export function folderName(ctx: Ctx, c: Conversation): string {
	if (c.inAppFolder.get()) return ctx.s.appData;
	const cwd = c.cwd.get();
	return cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? (cwd || ctx.s.folderChip);
}

/** Model and thinking-level selects (other categories are not shown). */
export const shownOptions = (c: Conversation): ConfigChoice[] => c.configOptions.get().filter((o) => (o.category === 'model' || o.category === 'thought_level') && o.options.length > 0);

export function optionEntries(ctx: Ctx, c: Conversation, o: ConfigChoice): MenuEntry[] {
	return [
		{ note: true, label: o.name },
		...o.options.map((x) => ({ label: optionValueLabel(ctx.lang, o, x), hint: x.description, checked: x.value === o.currentValue, run: () => void c.setOption(o.id, x.value) })),
	];
}

export function modeEntries(ctx: Ctx, c: Conversation): MenuEntry[] {
	const modes = c.modes.peek();
	if (!modes) return [];
	const denied = c.agent.peek()?.deniedModes ?? [];
	return [
		{ note: true, label: ctx.s.permissionMode },
		...modes.available.map((m) => ({ label: modeLabel(ctx.lang, m), hint: modeDescription(ctx.lang, m), checked: m.id === modes.current, disabled: denied.includes(m.id), run: () => void c.setMode(m.id) })),
	];
}

/** One row of the options: what it is, its value now, and its choices. */
export interface OptionRow {
	key: string;
	icon: IconName;
	label: string;
	value: string;
	/** A tooltip (the folder's full path). */
	hint?: string;
	disabled?: boolean;
	/** Folder lists are wider and load from the computer. */
	wide?: boolean;
	/** The choices shown in place (rows without `open`). */
	entries?(): MenuEntry[] | Promise<MenuEntry[]>;
	/** A panel of its own instead of choices in place (the folder picker), anchored to the options button. */
	open?(anchor: HTMLElement): void;
}

/** The rows the conversation offers now, in order: folder, model, thinking effort, permissions. Reads signals (subscribes in an effect). */
export function optionRows(ctx: Ctx, c: Conversation): OptionRow[] {
	const { s } = ctx;
	const rows: OptionRow[] = [];
	if (c.cwd.get() || c.hasAppFolder.get()) {
		rows.push({ key: 'folder', icon: c.inAppFolder.get() ? 'database' : 'folder', label: s.folderChip, value: folderName(ctx, c), hint: c.cwd.get(), disabled: c.status.get() !== 'online', wide: true, open: (anchor) => openFolderPicker(ctx, c, anchor) });
	}
	const options = shownOptions(c);
	for (const category of ['model', 'thought_level'] as const) {
		options
			.filter((o) => o.category === category)
			.forEach((o, i) => {
				const label = i ? o.name : category === 'model' ? s.optionModel : s.optionEffort;
				rows.push({ key: `option:${o.id}`, icon: category === 'model' ? 'sparkles' : 'brain', label, value: optionValue(ctx, o), entries: () => optionEntries(ctx, c, o).slice(1) });
			});
	}
	const modes = c.modes.get();
	if (modes) {
		const now = modes.available.find((m) => m.id === modes.current);
		const name = now ? modeLabel(ctx.lang, now) : modes.current;
		rows.push({ key: 'mode', icon: 'shield', label: s.optionPermissions, value: name, entries: () => modeEntries(ctx, c).slice(1) });
	}
	return rows;
}

function optionValue(ctx: Ctx, o: ConfigChoice): string {
	const now = o.options.find((x) => x.value === o.currentValue);
	return now ? optionValueLabel(ctx.lang, o, now) : o.currentValue;
}

/**
 * The permission mode's name when it lets the agent act without asking: any
 * mode but the agent's first (its default, asking one), except modes that
 * never act (plan, read-only). Empty otherwise. Reads signals.
 */
export function actsWithoutAsking(ctx: Pick<Ctx, 'lang'>, c: Conversation): string {
	const modes = c.modes.get();
	if (!modes || !modes.available.length || modes.current === modes.available[0]!.id || /plan|read[-_ ]?only/i.test(modes.current)) return '';
	const now = modes.available.find((m) => m.id === modes.current);
	return now ? modeLabel(ctx.lang, now) : modes.current;
}

/** The line that says what the agent may do unasked, true for the agent at hand: its mode first,
 * then the two agents without a mode that asks (crates/webacp-cli/src/agents/mod.rs). Reads signals. */
export function reassurance(ctx: Pick<Ctx, 'lang' | 's'>, c: Conversation): string {
	const { s } = ctx;
	const mode = actsWithoutAsking(ctx, c);
	if (mode) return t(s.reassureFree, { mode });
	const agent = c.agent.get();
	if (agent?.id === 'pi') return t(s.reassureNever, { agent: agent.name });
	if (agent?.id === 'hermes') return t(s.reassureSome, { agent: agent.name });
	return s.reassure;
}
