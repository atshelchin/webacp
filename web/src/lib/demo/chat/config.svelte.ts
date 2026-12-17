// The agent's session config options shown as composer chips (model,
// thinking effort) and its permission mode: what the session offers, the
// person's choices kept per agent for the next sessions, and changes made
// during a reply held until the turn ends.

import { get } from 'svelte/store';
import { lang, ui } from '../../i18n.ts';
import type { ConfigChoice, Mode, ModeState } from './types.ts';
import { ChatPart, loadJson, message, saveJson } from './util.ts';

export const TURBO_MODE_ID = 'turbo';
export const MODE_CHOICE_KEY = '__mode';
const BYPASS_IDS = new Set(['bypassPermissions', 'bypass', 'fullAccess', 'full-access', 'danger-full-access', 'yolo', TURBO_MODE_ID]);

function flattenOptions(opts: any[] = []): { value: string; name: string; description?: string }[] {
	return opts
		.flatMap((x: any) => (Array.isArray(x?.options) ? x.options : [x]))
		.filter((x: any) => x && x.value !== undefined)
		.map((x: any) => ({
			value: String(x.value),
			name: String(x.name ?? x.value),
			...(x.description ? { description: String(x.description) } : {})
		}));
}

function hasNativeBypass(modes: Mode[]): boolean {
	return modes.some(
		(m) => BYPASS_IDS.has(m.id) || (m.id === 'auto' && /automatically approve/i.test(m.description ?? ''))
	);
}

function pickTurboBacking(modes: Mode[], denied: string[] = []): string | undefined {
	for (const id of ['auto', 'accept-edits', 'acceptEdits', 'build', 'smart_approve']) {
		if (modes.some((m) => m.id === id) && !denied.includes(id)) return id;
	}
	return modes.find((m) => m.id !== 'plan' && m.id !== 'read-only' && !denied.includes(m.id))?.id;
}

export class Config extends ChatPart {
	#pendingOptions = new Map<string, string>();
	#pendingMode: string | null = null;
	#pendingForAgent = '';

	clearPending() {
		this.#pendingOptions.clear();
		this.#pendingMode = null;
		this.#pendingForAgent = '';
	}

	/** Record the modes and config options advertised by a newly started/loaded session. */
	takeSession(session: any, forAgentId = this.chat.agentId, isNewSession = false) {
		if (!forAgentId || forAgentId !== this.chat.agentId) return;
		const modes = readModes(session, true, this.chat.agent?.deniedModes);
		if (modes) {
			this.syncModes(modes, forAgentId);
		} else {
			this.chat.modes = null;
			this.chat.modesForAgent = '';
		}
		this.takeOptions(session?.configOptions, session?.models, forAgentId, isNewSession);
	}

	/** Apply any user-saved model/effort/mode preferences onto the active session. */
	async restoreSessionChoices(forAgentId = this.chat.agentId) {
		const chat = this.chat;
		if (!forAgentId || forAgentId !== chat.agentId) return;
		const chosen = chat.s.choices[forAgentId] ?? {};
		for (const option of chat.configOptions) {
			if (chat.agentId !== forAgentId) return;
			const want = chosen[option.id];
			if (want && want !== option.currentValue && option.options.some((o) => o.value === want)) {
				await this.setOption(option.id, want);
				if (chat.agentId !== forAgentId) return;
			}
		}
		const wantMode = chosen[MODE_CHOICE_KEY];
		if (
			wantMode &&
			chat.agentId === forAgentId &&
			chat.modes &&
			wantMode !== chat.modes.current &&
			!chat.agent?.deniedModes?.includes(wantMode) &&
			chat.modes.available.some((m) => m.id === wantMode)
		) {
			await this.setMode(wantMode);
		}
	}

	syncModes(incoming: ModeState | null, forAgentId = this.chat.agentId) {
		if (!incoming || !forAgentId || forAgentId !== this.chat.agentId) return;
		const prev = this.chat.modesForAgent === forAgentId ? this.chat.modes : null;
		const keepTurbo =
			prev?.current === TURBO_MODE_ID &&
			incoming.available.some((m) => m.id === TURBO_MODE_ID) &&
			!this.chat.agent?.deniedModes?.includes(TURBO_MODE_ID) &&
			(incoming.current === incoming.turboBacking || incoming.current === prev.turboBacking);
		const merged: ModeState = keepTurbo ? { ...incoming, current: TURBO_MODE_ID } : incoming;
		this.chat.modes = merged;
		this.chat.modesForAgent = forAgentId;
		saveJson(`webacp.modes.v2.${forAgentId}`, { agent: forAgentId, modes: $state.snapshot(merged) });
	}

	onModeUpdate(modeId: string) {
		const modes = this.chat.modes;
		if (!modes) return;
		if (modes.current === TURBO_MODE_ID && modeId === modes.turboBacking) return;
		modes.current = modeId;
	}

	/** The agent's config option selects, kept for the next session too. */
	takeOptions(options: any[] | undefined, models?: any, forAgentId = this.chat.agentId, clearIfAbsent = false) {
		if (!forAgentId || forAgentId !== this.chat.agentId) return;
		if (Array.isArray(options)) {
			const modeUpdate = readModes({ configOptions: options }, false, this.chat.agent?.deniedModes);
			if (modeUpdate) this.syncModes(modeUpdate, forAgentId);
		}
		const selects: ConfigChoice[] = Array.isArray(options)
			? options
					.filter((o) => o?.type === 'select' && o.id !== 'mode' && o.category !== 'mode' && o.id !== 'provider')
					.map((o) => ({
						id: o.id,
						name: o.name,
						category: o.category,
						currentValue: String(o.currentValue ?? ''),
						via: 'config' as const,
						options: flattenOptions(o.options)
					}))
					.filter((o) => o.options.length > 0)
			: [];
		if (models?.availableModels?.length && !selects.some((o) => o.category === 'model' || o.id === 'model')) {
			selects.unshift({
				id: 'model',
				name: 'Model',
				category: 'model',
				currentValue: String(models.currentModelId ?? models.availableModels[0].modelId),
				via: 'set_model',
				options: models.availableModels.map((m: any) => ({
					value: String(m.modelId),
					name: String(m.name ?? m.modelId),
					...(m.description ? { description: String(m.description) } : {})
				}))
			});
		}
		if (!Array.isArray(options) && !selects.length) {
			if (!clearIfAbsent) return;
			this.chat.configOptions = [];
			this.chat.optionsForAgent = forAgentId;
			saveJson(`webacp.options.v2.${forAgentId}`, { agent: forAgentId, options: [] });
			return;
		}
		this.chat.configOptions = selects;
		this.chat.optionsForAgent = forAgentId;
		saveJson(`webacp.options.v2.${forAgentId}`, { agent: forAgentId, options: $state.snapshot(this.chat.configOptions) });
	}

	/** Before a session: the selects and modes seen last time for this agent. */
	cachedOptions() {
		const agentId = this.chat.agentId;
		if (!agentId) {
			this.chat.configOptions = [];
			this.chat.optionsForAgent = '';
			this.chat.modes = null;
			this.chat.modesForAgent = '';
			return;
		}
		const storedOpts = loadJson<{ agent?: string; options?: ConfigChoice[] } | null>(`webacp.options.v2.${agentId}`, null);
		const cached: ConfigChoice[] = storedOpts?.agent === agentId && Array.isArray(storedOpts.options) ? storedOpts.options : [];
		const chosen = this.chat.s.choices[agentId] ?? {};
		this.chat.configOptions = cached.map((o) => ({ ...o, currentValue: chosen[o.id] ?? o.currentValue }));
		this.chat.optionsForAgent = agentId;

		const storedModes = loadJson<{ agent?: string; modes?: ModeState } | null>(`webacp.modes.v2.${agentId}`, null);
		const cachedModes = storedModes?.agent === agentId ? storedModes.modes : null;
		const denied = this.chat.agent?.deniedModes ?? [];
		const wantMode = chosen[MODE_CHOICE_KEY];
		if (cachedModes?.available?.length) {
			const validWant =
				wantMode && !denied.includes(wantMode) && cachedModes.available.some((m) => m.id === wantMode) ? wantMode : undefined;
			this.chat.modes = { ...cachedModes, current: validWant ?? cachedModes.current };
			this.chat.modesForAgent = agentId;
		} else {
			const fallback = defaultModesFor(agentId, denied);
			if (fallback) {
				const validWant = wantMode && !denied.includes(wantMode) && fallback.available.some((m) => m.id === wantMode) ? wantMode : undefined;
				this.chat.modes = { ...fallback, current: validWant ?? fallback.current };
				this.chat.modesForAgent = agentId;
			} else {
				this.chat.modes = null;
				this.chat.modesForAgent = '';
			}
		}
	}

	/** Choose a model, an effort… : now if a session runs, and for the next ones. */
	async setOption(configId: string, value: string) {
		const chat = this.chat;
		const targetAgent = chat.agentId;
		const targetSession = chat.sessionId;
		const choices = chat.s.choices;
		choices[targetAgent] = { ...(choices[targetAgent] ?? {}), [configId]: value };
		saveJson('webacp.choices', choices);
		const option = chat.configOptions.find((o) => o.id === configId);
		const previous = option?.currentValue;
		if (option) option.currentValue = value;
		if (!targetSession || chat.phase !== 'ready') return;
		// During a reply: for the next message (applied when the turn ends).
		if (chat.busy) {
			this.#pendingForAgent = targetAgent;
			this.#pendingOptions.set(configId, value);
			return;
		}
		try {
			if (option?.via === 'set_model') {
				await chat.conn!.request('session/set_model', { sessionId: targetSession, modelId: value });
			} else {
				const result = await chat.conn!.request('session/set_config_option', { sessionId: targetSession, configId, value });
				if (chat.agentId !== targetAgent || chat.sessionId !== targetSession) return;
				this.takeOptions(result?.configOptions, undefined, targetAgent);
			}
		} catch (error) {
			if (chat.agentId === targetAgent && chat.sessionId === targetSession && option && previous !== undefined) {
				option.currentValue = previous;
			}
			chat.notice(message(error), 'error');
		}
	}

	/** Whether a choice made during the reply waits for the turn to end. */
	get hasPending(): boolean {
		return this.#pendingForAgent === this.chat.agentId && (this.#pendingOptions.size > 0 || this.#pendingMode !== null);
	}

	async applyPendingOptions() {
		const targetAgent = this.chat.agentId;
		if (this.#pendingForAgent !== targetAgent) {
			this.clearPending();
			return;
		}
		const pending = [...this.#pendingOptions];
		const pendingMode = this.#pendingMode;
		this.clearPending();
		for (const [configId, value] of pending) {
			if (this.chat.agentId !== targetAgent) return;
			await this.setOption(configId, value);
		}
		if (pendingMode !== null && this.chat.agentId === targetAgent) await this.setMode(pendingMode);
	}

	async setMode(id: string) {
		const chat = this.chat;
		if (!chat.modes) return;
		const targetAgent = chat.agentId;
		const targetSession = chat.sessionId;
		if (chat.agent?.deniedModes?.includes(id)) {
			chat.notice(ui(get(lang)).notices.deniedMode(chat.agentName || targetAgent, id), 'error');
			return;
		}
		const choices = chat.s.choices;
		if (targetAgent) {
			choices[targetAgent] = { ...(choices[targetAgent] ?? {}), [MODE_CHOICE_KEY]: id };
			saveJson('webacp.choices', choices);
		}
		const previous = chat.modes.current;
		chat.modes.current = id;
		if (targetAgent) saveJson(`webacp.modes.v2.${targetAgent}`, { agent: targetAgent, modes: $state.snapshot(chat.modes) });
		if (id === TURBO_MODE_ID) chat.permissions.approveAllWaiting();

		if (chat.modes.via === 'client') return;
		const nativeTarget = id === TURBO_MODE_ID ? chat.modes.turboBacking : id;
		if (!nativeTarget) return;
		if (chat.agent?.deniedModes?.includes(nativeTarget)) return;
		if (!targetSession || chat.phase !== 'ready') return;
		if (chat.busy) {
			this.#pendingForAgent = targetAgent;
			this.#pendingMode = id;
			return;
		}
		try {
			await this.#sendNativeMode(nativeTarget, targetAgent, targetSession);
		} catch (error) {
			// For Turbo, client-side auto-approval remains active even if the backing native switch failed.
			if (id !== TURBO_MODE_ID && chat.agentId === targetAgent && chat.modes) {
				chat.modes.current = previous;
				if (targetAgent) {
					choices[targetAgent] = { ...(choices[targetAgent] ?? {}), [MODE_CHOICE_KEY]: previous };
					saveJson('webacp.choices', choices);
					saveJson(`webacp.modes.v2.${targetAgent}`, { agent: targetAgent, modes: $state.snapshot(chat.modes) });
				}
				chat.notice(message(error), 'error');
			}
		}
	}

	async #sendNativeMode(nativeTarget: string, targetAgent: string, targetSession: string) {
		const chat = this.chat;
		const modes = chat.modes;
		if (!modes || !chat.conn) return;
		if (modes.via === 'config') {
			const configId = modes.configId ?? 'mode';
			const result = await chat.conn.request('session/set_config_option', { sessionId: targetSession, configId, value: nativeTarget });
			if (chat.agentId !== targetAgent || chat.sessionId !== targetSession) return;
			this.takeOptions(result?.configOptions, undefined, targetAgent);
			return;
		}
		try {
			await chat.conn.request('session/set_mode', { sessionId: targetSession, modeId: nativeTarget });
		} catch (error: any) {
			if (error?.code === -32601) {
				const result = await chat.conn.request('session/set_config_option', {
					sessionId: targetSession,
					configId: modes.configId ?? 'mode',
					value: nativeTarget
				});
				if (chat.agentId !== targetAgent || chat.sessionId !== targetSession) return;
				modes.via = 'config';
				this.takeOptions(result?.configOptions, undefined, targetAgent);
				return;
			}
			throw error;
		}
	}

	/** Cycle through enabled permission modes (e.g. via Shift+Tab in the composer). */
	async cycleMode(step = 1) {
		const modes = this.chat.modes;
		if (!modes?.available?.length) return;
		const denied = this.chat.agent?.deniedModes ?? [];
		const enabled = modes.available.filter((m) => !denied.includes(m.id));
		if (enabled.length < 2) return;
		const idx = enabled.findIndex((m) => m.id === modes.current);
		const next = enabled[(Math.max(0, idx) + step + enabled.length) % enabled.length];
		if (next) await this.setMode(next.id);
	}
}

const DEFAULT_AGENT_MODES: Record<string, { id: string; name: string; description?: string }[]> = {
	antigravity: [
		{ id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
		{ id: 'accept-edits', name: 'Accept edits', description: 'Auto-approve file edits; ask before commands.' },
		{ id: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
		{ id: 'plan', name: 'Plan', description: 'Plan changes and review before applying.' }
	],
	claude: [
		{ id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
		{ id: 'acceptEdits', name: 'Accept edits', description: 'Auto-approve file edits; ask before commands.' },
		{ id: 'plan', name: 'Plan', description: 'Plan changes without making edits.' },
		{ id: 'dontAsk', name: "Don't ask", description: 'Run without prompting for routine confirmations.' },
		{ id: 'bypassPermissions', name: 'Bypass', description: 'Bypass permission prompts.' }
	],
	codex: [
		{ id: 'read-only', name: 'Read-only', description: 'Inspect files without modifying workspace.' },
		{ id: 'auto', name: 'Auto', description: 'Automatically approve edits in workspace.' },
		{ id: 'full-access', name: 'Full access', description: 'Unrestricted edits and commands.' }
	],
	opencode: [
		{ id: 'build', name: 'Build', description: 'Default editing and command mode.' },
		{ id: 'plan', name: 'Plan', description: 'Plan changes before executing.' }
	],
	goose: [
		{ id: 'approve', name: 'Approve', description: 'Ask before running tools.' },
		{ id: 'smart_approve', name: 'Smart approve', description: 'Auto-approve read-only and low-risk tools.' },
		{ id: 'auto', name: 'Auto', description: 'Auto-approve tool calls.' }
	],
	codebuddy: [
		{ id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
		{ id: 'auto', name: 'Auto', description: 'Auto-approve safe actions.' },
		{ id: 'dontAsk', name: "Don't ask", description: 'Run without confirmation prompts.' },
		{ id: 'fullAccess', name: 'Full access', description: 'Unrestricted session permissions.' }
	]
};

/** Built-in mode list shown before the first live session advertises modes (e.g. restored sessions). */
export function defaultModesFor(agentId: string, denied: string[] = []): ModeState | null {
	if (!agentId) return null;
	const presets = DEFAULT_AGENT_MODES[agentId];
	if (presets?.length) {
		return readModes({ modes: { currentModeId: presets[0].id, availableModes: presets } }, true, denied);
	}
	return readModes({}, true, denied);
}

export function readModes(session: any, fallbackClient = true, denied: string[] = []): ModeState | null {
	if (session?.modes?.availableModes?.length) {
		const available: Mode[] = session.modes.availableModes.map((m: any) => ({
			id: m.id,
			name: m.name ?? m.id,
			...(m.description ? { description: m.description } : {})
		}));
		const current = session.modes.currentModeId ?? available[0]?.id ?? 'default';
		if (hasNativeBypass(available)) return { current, available, via: 'modes' };
		const turboBacking = pickTurboBacking(available, denied);
		return {
			current,
			available: [
				...available,
				{ id: TURBO_MODE_ID, name: 'Turbo', description: 'Auto-approve all tool and command permissions in this session.' }
			],
			via: 'modes',
			...(turboBacking ? { turboBacking } : {})
		};
	}
	const option = session?.configOptions?.find((o: any) => o?.type === 'select' && (o.id === 'mode' || o.category === 'mode'));
	if (option) {
		const flat = flattenOptions(option.options);
		if (flat.length) {
			const available: Mode[] = flat.map((o) => ({
				id: o.value,
				name: o.name,
				...(o.description ? { description: o.description } : {})
			}));
			const current = String(option.currentValue ?? available[0]?.id ?? 'default');
			if (hasNativeBypass(available)) return { current, available, via: 'config', configId: option.id };
			const turboBacking = pickTurboBacking(available, denied);
			return {
				current,
				available: [
					...available,
					{ id: TURBO_MODE_ID, name: 'Turbo', description: 'Auto-approve all tool and command permissions in this session.' }
				],
				via: 'config',
				configId: option.id,
				...(turboBacking ? { turboBacking } : {})
			};
		}
	}
	if (fallbackClient && session && typeof session === 'object') {
		return {
			current: 'default',
			available: [
				{ id: 'default', name: 'Default', description: 'Ask before edits and commands.' },
				{ id: TURBO_MODE_ID, name: 'Turbo', description: 'Auto-approve all tool and command permissions in this session.' }
			],
			via: 'client'
		};
	}
	return null;
}
