// A GenUI document someone can use on the landing page, before connecting anything: the app's own
// components (src/core/runtime.ts) running a script the business wrote (hero.play in site.json).
// There is no agent there, so only what the page does by itself is accepted: local components and
// local actions. The page is complete without JavaScript: the document's visible words are in the
// markup, and play-client.ts puts the working block in their place.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type JsonObject, type UIDocument, type UINode, truthy, validateDocument } from '../src/core/protocol.ts';
import { componentTypes, getComponent } from '../src/core/registry.ts';
import { Store, evaluate, toText } from '../src/core/store.ts';
import { SHELL_ICONS } from '../src/icons/icons.ts';
import { type Html, html, raw } from './html.ts';

/** Components whose code is in the one script the page loads (nothing fetched later, no sandbox). */
const LOCAL = new Set([
	...['column', 'row', 'grid', 'stack', 'spacer', 'divider', 'card', 'tabs', 'tab', 'accordion', 'section'],
	...['heading', 'text', 'caption', 'badge', 'icon', 'code'],
	...['input', 'textarea', 'select', 'radio', 'checkbox', 'switch', 'slider', 'button', 'form'],
	...['table', 'list', 'progress', 'statistic', 'alert'],
]);
/** Actions that need neither the agent, nor the app's server, nor another site. */
const ACTIONS = new Set(['setState', 'toggle', 'increment', 'if', 'speak', 'copy']);

const MAX_BYTES = 64 * 1024;

/** Reads and checks a play document; every problem is `<at>: …`. */
export function parsePlay(text: string, at: string): { doc: UIDocument } | { errors: string[] } {
	if (text.length > MAX_BYTES) return { errors: [`${at}: is too large (at most ${MAX_BYTES / 1024} KB)`] };
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch (e) {
		return { errors: [`${at}: is not valid JSON: ${(e as Error).message}`] };
	}
	const r = validateDocument(json, { lookup: getComponent });
	if (!r.ok) return { errors: r.errors.map((e) => `${at}: ${e}`) };
	const errors: string[] = [];
	const actions = (v: unknown, where: string): void => {
		if (Array.isArray(v)) return v.forEach((x) => actions(x, where));
		const a = v as { type: string; then?: unknown; else?: unknown };
		if (!ACTIONS.has(a.type)) errors.push(`${at}: ${where}: a "${a.type}" action does not work on the landing page (no agent there); use ${[...ACTIONS].join(', ')}`);
		if (a.then) actions(a.then, where);
		if (a.else) actions(a.else, where);
	};
	const walk = (n: UINode): void => {
		if (!LOCAL.has(n.type)) errors.push(`${at}: "${n.id}": a "${n.type}" cannot be used on the landing page; use ${componentTypes().filter((t) => LOCAL.has(t)).join(', ')}`);
		// The highlighter is not on the page; a diff needs none.
		if (n.type === 'code' && n.language !== undefined && n.language !== 'diff') errors.push(`${at}: "${n.id}".language: on the landing page code is plain, or a "diff"`);
		for (const [prop, spec] of Object.entries(getComponent(n.type)?.props ?? {})) {
			const v = n[prop];
			if (v === undefined || v === null) continue;
			if (spec.kind === 'action') actions(v, `"${n.id}".${prop}`);
			else if ((prop === 'icon' || (n.type === 'icon' && prop === 'name')) && !(SHELL_ICONS as string[]).includes(String(v))) errors.push(`${at}: "${n.id}".${prop}: use one of ${SHELL_ICONS.join(', ')}`);
		}
		n.children?.forEach(walk);
	};
	walk(r.value.root);
	return errors.length ? { errors } : { doc: r.value };
}

/** The words of the document as it first shows, as plain markup. */
export function playOutline(doc: UIDocument): Html {
	const store = new Store({ ...(doc.state ?? {}) } as JsonObject);
	const read = (p: string) => store.get(p);
	const value = (v: unknown) => evaluate(v, read);
	const out: Html[] = [];
	const say = (v: unknown, cls?: string) => {
		const s = v === undefined || v === null ? '' : toText(value(v));
		if (s.trim()) out.push(cls ? html`<p class="${cls}">${s}</p>` : html`<p>${s}</p>`);
	};
	const choices = (v: unknown) => {
		const list = value(v);
		if (Array.isArray(list)) say(list.map((o) => toText((o && typeof o === 'object' && !Array.isArray(o) ? (o.label ?? o.value) : o) ?? '')).join(' · '));
	};
	const walk = (n: UINode): void => {
		if (n.visible !== undefined && n.visible !== null && !truthy(value(n.visible))) return;
		if (n.type === 'heading') say(n.text, 'play-static-title');
		else if (n.type === 'button') say(n.text, 'play-static-choice');
		else if (n.type === 'code') out.push(html`<pre class="play-static-code">${toText(value(n.text))}</pre>`);
		else for (const k of ['title', 'label', 'description', 'text']) say(n[k]);
		if (n.type === 'radio' || n.type === 'select') choices(n.options);
		if (n.type === 'list') choices(n.items);
		n.children?.forEach(walk);
	};
	walk(doc.root);
	return html`${out}`;
}

/** JSON in a data block (never run, so no CSP rule applies): no `</script>` breakout. */
export function playData(doc: UIDocument): Html {
	return raw(`<script type="application/json">${JSON.stringify(doc).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')}</script>`);
}

let script: Promise<string> | undefined;
/** The page's one script: the runtime with the local components, everything it would load later left out. */
export function playScript(): Promise<string> {
	return (script ??= (async () => {
		const r = await Bun.build({
			entrypoints: [join(import.meta.dir, 'play-client.ts')],
			target: 'browser',
			format: 'esm',
			minify: true,
			plugins: [{ name: 'local-only', setup: (b) => void b.onResolve({ filter: /.*/ }, (a) => (a.kind === 'dynamic-import' ? { path: `./not-on-this-page/${a.path.split('/').pop()}`, external: true } : undefined)) }],
		});
		if (!r.success || r.outputs.length !== 1) throw new AggregateError(r.logs, `site/play-client.ts: ${r.logs.map(String).join('\n') || `${r.outputs.length} files instead of one`}`);
		return r.outputs[0].text();
	})().catch((e) => {
		script = undefined;
		throw e;
	}));
}

const STYLES = join(import.meta.dir, '..', 'src', 'styles');
/** The components' rules without the tokens and the page's base (the site has its own). */
export function playCss(): string {
	const css = readFileSync(join(STYLES, 'theme.css'), 'utf8');
	const at = css.indexOf('/* ---- Layout ---');
	const edge = /\.g-input, \.g-checkbox, \.g-radio \{ --g-edge:[^}]*\}/.exec(css)?.[0];
	if (at < 0 || !edge) throw new Error('src/styles/theme.css: the "Layout" heading or the --g-edge rule was not found');
	// Of the rich text, only code blocks (without a highlighter's colors for words).
	const rich = readFileSync(join(STYLES, 'rich.css'), 'utf8');
	const code = /\/\* ---- Code blocks -[\s\S]*?(?=\n\/\* ---- )/.exec(rich)?.[0];
	if (!code) throw new Error('src/styles/rich.css: the "Code blocks" heading was not found');
	return `[hidden] { display: none !important; }\n${edge}\n${css.slice(at)}\n${code.replace(/^\.g-rich-code \.hljs-.*\n/gm, '')}`;
}
