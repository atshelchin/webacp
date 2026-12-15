// The agent's session config options shown as composer chips (model,
// thinking effort) and its permission mode: what the session offers, the
// person's choices kept per agent for the next sessions, and changes made
// during a reply held until the turn ends.

import type { Chat } from './chat.svelte.ts';
import type { ConfigChoice } from './types.ts';
import { loadJson, message } from './util.ts';

/** The config option categories shown as composer chips (the mode has its own). */
const CHIP_CATEGORIES = ['model', 'thought_level'];

export class Config {
	readonly chat: Chat;

	constructor(chat: Chat) {
		this.chat = chat;
	}

	/** The agent's config option selects, kept for the next session too. */
	takeOptions(options: any[] | undefined) {
		if (!Array.isArray(options)) return;
		this.chat.configOptions = options
			.filter((o) => o?.type === 'select' && CHIP_CATEGORIES.includes(o.category))
			.map((o) => ({
				id: o.id,
				name: o.name,
				category: o.category,
				currentValue: o.currentValue,
				// Options may come in groups: flatten them.
				options: (o.options ?? []).flatMap((x: any) => (Array.isArray(x.options) ? x.options : [x])).map((x: any) => ({ value: x.value, name: x.name, description: x.description }))
			}));
		localStorage.setItem(`webacp.options.${this.chat.agentId}`, JSON.stringify($state.snapshot(this.chat.configOptions)));
	}

	/** Before a session: the selects seen last time for this agent. */
	cachedOptions() {
		const cached: ConfigChoice[] = loadJson(`webacp.options.${this.chat.agentId}`, []);
		const chosen = this.chat.s.choices[this.chat.agentId] ?? {};
		this.chat.configOptions = cached.map((o) => ({ ...o, currentValue: chosen[o.id] ?? o.currentValue }));
	}

	/** Choose a model, an effort… : now if a session runs, and for the next ones. */
	async setOption(configId: string, value: string) {
		const chat = this.chat;
		const choices = chat.s.choices;
		choices[chat.agentId] = { ...(choices[chat.agentId] ?? {}), [configId]: value };
		localStorage.setItem('webacp.choices', JSON.stringify(choices));
		const option = chat.configOptions.find((o) => o.id === configId);
		const previous = option?.currentValue;
		if (option) option.currentValue = value;
		if (!chat.sessionId || chat.phase !== 'ready') return;
		// During a reply: for the next message (applied when the turn ends).
		if (chat.busy) {
			this.#pendingOptions.set(configId, value);
			return;
		}
		try {
			const result = await chat.conn!.request('session/set_config_option', { sessionId: chat.sessionId, configId, value });
			this.takeOptions(result?.configOptions);
		} catch (error) {
			if (option && previous !== undefined) option.currentValue = previous;
			chat.notice(message(error), 'error');
		}
	}

	#pendingOptions = new Map<string, string>();

	/** Whether a choice made during the reply waits for the turn to end. */
	get hasPending(): boolean {
		return this.#pendingOptions.size > 0;
	}

	async applyPendingOptions() {
		const pending = [...this.#pendingOptions];
		this.#pendingOptions.clear();
		for (const [configId, value] of pending) await this.setOption(configId, value);
	}

	async setMode(id: string) {
		const chat = this.chat;
		if (!chat.modes || id === chat.modes.current) return;
		const previous = chat.modes.current;
		chat.modes.current = id;
		try {
			await chat.conn!.request('session/set_mode', { sessionId: chat.sessionId, modeId: id });
		} catch (error) {
			chat.modes.current = previous;
			chat.notice(message(error), 'error');
		}
	}
}

export function readModes(session: any) {
	if (session?.modes) return { current: session.modes.currentModeId, available: session.modes.availableModes };
	const option = session?.configOptions?.find((o: any) => o.id === 'mode');
	if (option) return { current: option.currentValue, available: option.options.map((o: any) => ({ id: o.value, name: o.name })) };
	return null;
}
