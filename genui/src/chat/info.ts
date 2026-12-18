// The device's answers, checked: anything of the wrong type is dropped or
// defaulted, so a malformed answer never reaches the views.
import type { AgentInfo, ConfigChoice, DeviceInfo, Modes, Parked, PlanEntry, ToolContent } from './types.ts';
import { isObject, num, str, stringList } from './util.ts';

export function readInfo(v: unknown): DeviceInfo {
	const o = isObject(v) ? v : {};
	const agents: AgentInfo[] = (Array.isArray(o.agents) ? o.agents : [])
		.filter((a: unknown) => isObject(a) && typeof a.id === 'string' && a.id)
		.slice(0, 50)
		.map((a: any) => ({
			id: str(a.id, 64),
			name: str(a.name, 120) || str(a.id, 64),
			available: a.available === true,
			deniedModes: stringList(a.deniedModes, 50, 64),
			...(typeof a.command === 'string' ? { command: str(a.command, 300) } : {}),
			...(a.bare === true ? { bare: true } : {}),
		}));
	const parked: Parked[] = (Array.isArray(o.parked) ? o.parked : [])
		.filter((p: unknown) => isObject(p) && typeof p.run === 'number' && Array.isArray(p.sessions))
		.slice(0, 16)
		.map((p: any) => ({ run: p.run, agent: str(p.agent, 64), sessions: stringList(p.sessions, 50, 200), parkedSeconds: num(p.parkedSeconds) }));
	const limits = isObject(o.limits) ? o.limits : {};
	const info: DeviceInfo = {
		device: str(o.device, 64),
		name: str(o.name, 120) || 'your computer',
		version: str(o.version, 32) || '0',
		agents,
		roots: stringList(o.roots, 100, 4096),
		parked,
		limits: {
			agents: typeof limits.agents === 'number' && limits.agents >= 0 ? limits.agents : 4,
			runningAgents: num(limits.runningAgents),
			// Released devices (to 0.8.0) keep a page's agent 300 s (§3.7); `parkSeconds` comes only from the unreleased `terminals` patch.
			parkSeconds: typeof limits.parkSeconds === 'number' && limits.parkSeconds > 0 ? limits.parkSeconds : 300,
			terminals: num(limits.terminals),
			queued: num(limits.queued),
		},
		features: stringList(o.features, 32, 64),
		lockRoots: o.lockRoots === true,
		running: !!o.running,
	};
	if (isObject(o.speech))
		info.speech = {
			engine: typeof o.speech.engine === 'string' ? str(o.speech.engine, 64) : null,
			...(Array.isArray(o.speech.languages) ? { languages: stringList(o.speech.languages, 64, 16) } : {}),
			...(isObject(o.speech.call) && o.speech.call.rate === 16000 ? { call: { rate: 16000 } } : {}),
		};
	if ('workspace' in o) info.workspace = typeof o.workspace === 'string' ? str(o.workspace, 4096) : null;
	if ('memory' in o) info.memory = isObject(o.memory) ? { updating: o.memory.updating === true } : null;
	if (o.programKeys === true) info.programKeys = true;
	return info;
}

export function readModes(session: unknown): Modes | null {
	if (!isObject(session)) return null;
	const m = session.modes;
	if (isObject(m) && typeof m.currentModeId === 'string' && Array.isArray(m.availableModes)) {
		return {
			current: m.currentModeId,
			available: m.availableModes
				.filter((x: unknown) => isObject(x) && typeof x.id === 'string')
				.slice(0, 30)
				.map((x: any) => ({ id: x.id, name: str(x.name, 80) || x.id, ...(typeof x.description === 'string' ? { description: str(x.description, 300) } : {}) })),
		};
	}
	const option = Array.isArray(session.configOptions) ? session.configOptions.find((o: any) => isObject(o) && o.id === 'mode') : undefined;
	if (option && typeof option.currentValue === 'string' && Array.isArray(option.options)) {
		return { current: option.currentValue, available: option.options.filter((x: any) => isObject(x) && typeof x.value === 'string').map((x: any) => ({ id: x.value, name: str(x.name, 80) || x.value })) };
	}
	return null;
}

/** The config option categories shown as composer chips (the mode has its own picker). */
const CHIP_CATEGORIES = ['model', 'thought_level'];

export function readOptions(options: unknown): ConfigChoice[] | null {
	if (!Array.isArray(options)) return null;
	return options
		.filter((o) => isObject(o) && o.type === 'select' && CHIP_CATEGORIES.includes(o.category) && typeof o.id === 'string' && typeof o.currentValue === 'string')
		.slice(0, 10)
		.map((o: any) => ({
			id: o.id,
			name: str(o.name, 80) || o.id,
			category: o.category,
			currentValue: o.currentValue,
			// Options may come in groups: flatten them.
			options: (Array.isArray(o.options) ? o.options : [])
				.flatMap((x: any) => (isObject(x) && Array.isArray(x.options) ? x.options : [x]))
				.filter((x: any) => isObject(x) && typeof x.value === 'string')
				.slice(0, 100)
				.map((x: any) => ({ value: x.value, name: str(x.name, 120) || x.value, ...(typeof x.description === 'string' ? { description: str(x.description, 300) } : {}) })),
		}));
}

export function readPlan(entries: unknown): PlanEntry[] {
	return (Array.isArray(entries) ? entries : [])
		.filter((e) => isObject(e) && typeof e.content === 'string')
		.slice(0, 100)
		.map((e: any) => ({ content: str(e.content, 2000), status: str(e.status, 40) || 'pending', ...(typeof e.priority === 'string' ? { priority: str(e.priority, 40) } : {}) }));
}

const IMAGE_MIME = /^image\/(png|jpeg|gif|webp)$/;

/** ACP ToolCallContent → ours (§ACP tool calls): text, images, diffs, terminals. */
export function readToolContent(content: unknown): ToolContent[] {
	const out: ToolContent[] = [];
	for (const c of Array.isArray(content) ? content.slice(0, 50) : []) {
		if (!isObject(c)) continue;
		if (c.type === 'content' && isObject(c.content)) {
			const b = c.content;
			if (b.type === 'text' && typeof b.text === 'string') out.push({ type: 'text', text: str(b.text, 200_000) });
			else if (b.type === 'image' && typeof b.mimeType === 'string' && IMAGE_MIME.test(b.mimeType) && typeof b.data === 'string' && /^[A-Za-z0-9+/=\s]*$/.test(b.data))
				out.push({ type: 'image', mimeType: b.mimeType, data: b.data.replace(/\s+/g, '') });
		} else if (c.type === 'diff' && typeof c.path === 'string' && typeof c.newText === 'string') {
			out.push({ type: 'diff', path: str(c.path, 4096), oldText: typeof c.oldText === 'string' ? str(c.oldText, 500_000) : null, newText: str(c.newText, 500_000) });
		} else if (c.type === 'terminal' && typeof c.terminalId === 'string') {
			out.push({ type: 'terminal', terminalId: str(c.terminalId, 200) });
		}
	}
	return out;
}
