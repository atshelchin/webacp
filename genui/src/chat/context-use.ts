// How full the agent's context is, per session: what the agent reports (ACP
// `usage_update` {used, size, cost?}: claude-agent-acp, codex-acp, CodeBuddy, OpenCode
// and gemini-cli all send it), else an estimate from what passed through this page; and
// whether the agent can compact the conversation (`compact` in its
// `available_commands_update`, invoked by a prompt that is only "/compact").
import { computed, signal, type ReadonlySignal } from '../signal.ts';
import type { ContextPolicy, ContextUsage } from './types.ts';
import { isObject } from './util.ts';

/** Characters per token for the estimate (conservative: real text is often ~4). */
const CHARS_PER_TOKEN = 3.5;
/** What the agent holds before the first prompt (its own system prompt, tool definitions), tokens. */
const BASELINE_TOKENS = 20_000;
/** Context window assumed for an agent that does not say (tokens). */
const ASSUMED_WINDOW = 200_000;

export const DEFAULT_POLICY: ContextPolicy = { warnAt: 0.6, tidyAt: null };
/** Where the meter turns strong when no automatic tidy-up is set. */
export const STRONG_AT = 0.85;

/** A `usage_update` → usage, or null when malformed. */
export function readUsage(u: Record<string, unknown>): Omit<ContextUsage, 'fraction' | 'estimated'> | null {
	const used = u.used;
	const size = u.size;
	if (typeof used !== 'number' || typeof size !== 'number' || !Number.isFinite(used) || !Number.isFinite(size) || used < 0 || size <= 0) return null;
	const c = isObject(u.cost) ? u.cost : undefined;
	const cost = c && typeof c.amount === 'number' && Number.isFinite(c.amount) && typeof c.currency === 'string' ? { amount: c.amount, currency: c.currency.slice(0, 12) } : undefined;
	return { used: Math.round(used), size: Math.round(size), ...(cost ? { cost } : {}) };
}

/** An `available_commands_update`'s command names (lowercase, without "/"). */
export function readCommands(list: unknown): string[] {
	if (!Array.isArray(list)) return [];
	return list
		.slice(0, 200)
		.map((c) => (isObject(c) && typeof c.name === 'string' ? c.name.replace(/^\//, '').trim().toLowerCase().slice(0, 64) : ''))
		.filter(Boolean);
}

export class ContextUse {
	readonly #reported = signal<{ session: string; usage: Omit<ContextUsage, 'fraction' | 'estimated'> } | null>(null);
	readonly #chars = signal<{ session: string; n: number }>({ session: '', n: 0 });
	readonly #commands = signal<{ session: string; names: string[] }>({ session: '', names: [] });
	readonly usage: ReadonlySignal<ContextUsage | null>;
	readonly canCompact: ReadonlySignal<boolean>;

	constructor(private session: ReadonlySignal<string>) {
		this.usage = computed(() => {
			const sid = session.get();
			if (!sid) return null;
			const r = this.#reported.get();
			if (r && r.session === sid) return { ...r.usage, fraction: Math.min(1, r.usage.used / r.usage.size), estimated: false };
			const c = this.#chars.get();
			if (c.session !== sid || !c.n) return null;
			const used = Math.round(BASELINE_TOKENS + c.n / CHARS_PER_TOKEN);
			return { used, size: ASSUMED_WINDOW, fraction: Math.min(1, used / ASSUMED_WINDOW), estimated: true };
		});
		this.canCompact = computed(() => {
			const c = this.#commands.get();
			return c.session === session.get() && c.names.includes('compact');
		});
	}

	report(update: Record<string, unknown>): void {
		const usage = readUsage(update);
		const sid = this.session.peek();
		if (usage && sid) this.#reported.set({ session: sid, usage });
	}

	commands(list: unknown): void {
		const sid = this.session.peek();
		if (sid) this.#commands.set({ session: sid, names: readCommands(list) });
	}

	/** Text that went to or came from the agent in this session (for the estimate; not
	 * computed once the agent reports its usage). */
	count(chars: number | (() => number)): void {
		const sid = this.session.peek();
		if (!sid || this.#reported.peek()?.session === sid) return;
		const n = typeof chars === 'function' ? chars() : chars;
		if (!(n > 0)) return;
		const c = this.#chars.peek();
		this.#chars.set({ session: sid, n: (c.session === sid ? c.n : 0) + n });
	}
}

/** The policy from app.json `chat.context`, filled with the defaults. */
export function contextPolicy(p?: Partial<ContextPolicy>): ContextPolicy {
	return { warnAt: p?.warnAt ?? DEFAULT_POLICY.warnAt, tidyAt: p?.tidyAt ?? null };
}

/** How the composer shows the usage: nothing, a quiet meter, or a strong one. */
export function usageLevel(usage: ContextUsage | null, policy: ContextPolicy): 'none' | 'quiet' | 'strong' {
	if (!usage || usage.fraction < policy.warnAt) return 'none';
	return usage.fraction >= (policy.tidyAt ?? STRONG_AT) ? 'strong' : 'quiet';
}
