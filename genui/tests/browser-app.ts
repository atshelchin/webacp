// Full chat pages driven over CDP. Keep the browser's own media, rendering and
// input paths; each page supplies its device or account and its instrumentation.
import { validateConfig } from '../src/app/config.ts';
import { createHub } from '../src/chat/hub.ts';
import type { HubOptions } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { blockMounter, createApp } from '../src/chat-ui/app.ts';
import { loadLanguage, pickStrings } from '../src/i18n/i18n.ts';
import { signal } from '../src/signal.ts';
import { memoryBackend } from '../src/storage.ts';
import type { AppearanceMode } from '../src/styles/theme.ts';
import type { World } from './fake-relay.ts';

export const params = new URLSearchParams(location.search);
export const lang = params.get('lang') === 'zh' ? 'zh' : 'en';
/** `?project`: an app about the person's project (`chat.folder`). */
const projectFolder = params.has('project');

export async function browserApp(appId: string, appName: string) {
	const checked = validateConfig({ id: appId, brand: { name: appName }, chat: { greeting: 'Hello there', ...(projectFolder && { folder: 'project' }) } });
	if (!checked.ok) throw new Error(checked.errors.join('; '));
	const app = checked.value;
	await loadLanguage(lang);
	const { s } = pickStrings(lang);

	function mount(options: Pick<HubOptions, 'relay' | 'account' | 'label' | 'instructions' | 'env'>, appearance: AppearanceMode, toasts?: string[]) {
		const blocks = blockMounter();
		const hub = createHub({
			appId,
			appName,
			lang,
			projectFolder,
			...options,
			mountUi: blocks.mountUi,
			env: { ...options.env, location: { hash: () => '', replaceHash() {} } },
			timing: { save: 10, onlineStep: 10 },
		});
		const started = signal(false);
		const prefs = new Map<string, string>();
		const ui = createApp({
			hub,
			s,
			lang,
			app,
			account: null,
			capabilities: {},
			uiMounts: blocks.uiMounts,
			started,
			appearance: signal(appearance),
			setAppearance() {},
			language: lang,
			setLanguage() {},
			prefs: {
				getPref: (k) => prefs.get(k) ?? null,
				setPref: (k, v) => void (v === null ? prefs.delete(k) : prefs.set(k, v)),
			},
			toast: (text) => void toasts?.push(text),
		});
		document.body.append(ui.el);
		void hub.start().finally(() => started.set(true));
		return { hub, ui, c: () => hub.current.peek() };
	}

	async function local(world: World, options: { prefs?: ReturnType<typeof memoryPrefs>; appearance?: AppearanceMode; toasts?: string[] } = {}) {
		const kv = memoryBackend();
		await world.paired(kv);
		const { prefs = memoryPrefs(), appearance = params.get('theme') === 'dark' ? 'dark' : 'light', toasts } = options;
		const env = { prefs, session: memoryPrefs(), kv, fetch: world.fetch, socket: world.socket };
		return mount({ relay: world.relay, env }, appearance, toasts);
	}

	return { s, mount, local };
}

export const visible = (el: Element | null): el is HTMLElement => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';

/** Centre of the first visible element matching `selector`. Voice checks depend on the current scroll position. */
export function box(selector: string) {
	const el = [...document.querySelectorAll(selector)].find(visible);
	if (!el) return null;
	const r = el.getBoundingClientRect();
	return r.width && r.height ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
}

export const queries = {
	visible: (selector: string) => [...document.querySelectorAll(selector)].filter(visible).length,
	texts: (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter(visible).map((e) => e.textContent?.trim() ?? ''),
	text: (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].find(visible)?.textContent?.trim() ?? null,
	attr: (selector: string, name: string) => document.querySelector(selector)?.getAttribute(name) ?? null,
};
