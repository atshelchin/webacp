// The widget sandbox host's bootstrap: OUR code, the first and only script of
// widget.html, running in an opaque origin (iframe sandbox="allow-scripts").
//
// 1. Captures what it needs from the platform before anything else can touch it, and
//    removes WebRTC (its STUN/TURN traffic is outside every CSP directive).
// 2. Waits for exactly one init message: from the parent window, sent by the app's own
//    origin, with this page's nonce (the URL fragment) and one MessagePort. Anything else
//    is ignored, and nothing is waited for at all unless this frame's origin is opaque.
// 3. Narrows the CSP to the origins the person approved (src/widget/policy.ts), builds
//    the frozen `genui` bridge, and only then writes the agent's HTML into the document
//    with document.open/write/close: the real HTML parser, so scripts run in document
//    order (inline, external, defer, async, module), DOMContentLoaded and load fire,
//    and inline on* attributes work ('unsafe-inline' covers script-src-attr).
// The port stays in this closure; the bridge never hands it out, and the calls below
// go through functions captured here, so agent code that patches prototypes later
// cannot reach it. The page validates every message anyway: nothing here is trusted.
import baseCss from './widget-base.css' with { type: 'text' };
import kitCss from './widget-kit.css' with { type: 'text' };
import { narrowingPolicy } from './policy.ts';
import { createScenes } from './scenes.ts';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Theme = { scheme: 'light' | 'dark'; vars: Record<string, string> };

const W = window as any;
const apply = Reflect.apply;
const freeze = Object.freeze;
const getter = (proto: object, key: string) => Object.getOwnPropertyDescriptor(proto, key)?.get as (() => any) | undefined;
const dataOf = getter(MessageEvent.prototype, 'data')!;
const sourceOf = getter(MessageEvent.prototype, 'source')!;
const portsOf = getter(MessageEvent.prototype, 'ports')!;
const originOf = getter(MessageEvent.prototype, 'origin')!;
const postOnPort = MessagePort.prototype.postMessage;
const ua = (navigator as any).userActivation;
const uaActive = ua && getter(Object.getPrototypeOf(ua), 'isActive');
const parentWindow = W.parent;
const nonce = location.hash.slice(1);
// Any site can frame this page, and it chooses the fragment, so the nonce alone proves
// nothing. Agent code must run in an opaque origin, never on the app's: a frame embedded
// without sandbox="allow-scripts" has this origin, its storage and its keys, and boots
// nothing. The app page is served from the same origin as this file (src/widget/frame.ts
// uses /widget.html), and location.origin is the URL's origin even in a sandboxed
// document, so the init message must come from exactly there. (The build also sends
// frame-ancestors 'self' for this page, where the host serves _headers.)
const sandboxed = W.origin === 'null';
const appOrigin = location.origin;
const baseCsp = document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content') ?? '';

/** Transient user activation in this frame right now. */
const userActive = (): boolean => (uaActive ? !!apply(uaActive, ua, []) : true);

for (const key of Object.getOwnPropertyNames(W)) {
	if (/^(?:webkit|moz)?RTC/.test(key)) {
		try {
			delete W[key];
		} catch {
			// not configurable: leave it (the parent's frame-src and this page's CSP still apply)
		}
	}
}

// Brand checks that agent code cannot fake (own properties, swapped prototypes): the
// platform getters, captured before any agent code exists.
const nodeTypeOf = getter(Node.prototype, 'nodeType')!;
const localNameOf = getter(Element.prototype, 'localName')!;
const namespaceOf = getter(Element.prototype, 'namespaceURI')!;
const XHTML = 'http://www.w3.org/1999/xhtml';
const isElement = (n: unknown): n is Element => {
	try {
		return apply(nodeTypeOf, n, []) === 1;
	} catch {
		return false;
	}
};
/** An HTML element with this local name (false for anything that is not an Element). */
const isHtml = (n: unknown, name: string): boolean => isElement(n) && apply(localNameOf, n, []) === name && apply(namespaceOf, n, []) === XHTML;

// Child frames cannot load anything (frame-src / object-src 'none'), but an <iframe srcdoc>
// still runs inline script in a fresh realm, one that has WebRTC again. So frame-like
// elements are removed as soon as they appear: a MutationObserver callback runs at the next
// microtask checkpoint, before the srcdoc document can commit (that takes a task). Shadow
// roots are watched too (attachShadow and ElementInternals.shadowRoot are wrapped; the
// setHTMLUnsafe / parseHTMLUnsafe entry points are removed), and declarative shadow roots
// never come to exist (see neutralise below), so no frame sits in a root out of reach.
const FRAME_NAMES = new Set(['iframe', 'frame', 'frameset', 'object', 'embed', 'fencedframe', 'portal']);
const FRAME_SELECTOR = 'iframe,frame,frameset,object,embed,fencedframe,portal';
const LINK_PLACEHOLDER = 'basefont[data-genui-link]';
const removeNode = Element.prototype.remove;
const queryAll = Element.prototype.querySelectorAll;
const shadowOf = getter(Element.prototype, 'shadowRoot');
const frameGuard = new MutationObserver((records) => {
	for (const r of records) {
		if (r.type === 'attributes') unlink(r.target as Element);
		else for (const n of r.addedNodes) if (isElement(n)) sweep(n);
	}
});
function sweep(el: Element): void {
	if (FRAME_NAMES.has(apply(localNameOf, el, []))) return void apply(removeNode, el, []);
	if (isHtml(el, 'basefont')) return void restoreLink(el);
	unlink(el);
	const open = shadowOf && apply(shadowOf, el, []);
	if (open) watch(open);
	for (const f of apply(queryAll, el, [FRAME_SELECTOR])) apply(removeNode, f, []);
	for (const l of apply(queryAll, el, [LINK_PLACEHOLDER])) restoreLink(l);
	for (const a of apply(queryAll, el, ['a,area'])) unlink(a);
	for (const host of apply(queryAll, el, ['*'])) {
		const root = shadowOf && apply(shadowOf, host, []);
		if (root) watch(root);
	}
}
const watched = new WeakSet<Node>();
function watch(root: Node): void {
	if (watched.has(root)) return;
	watched.add(root);
	frameGuard.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
	for (const child of (root as ParentNode).children ?? []) sweep(child);
}
const attachShadow = Element.prototype.attachShadow;
Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
	const root = apply(attachShadow, this, [init]) as ShadowRoot;
	watch(root);
	return root;
};
const internalsRoot = W.ElementInternals && getter(W.ElementInternals.prototype, 'shadowRoot');
if (internalsRoot) {
	Object.defineProperty(W.ElementInternals.prototype, 'shadowRoot', {
		configurable: true,
		get(this: ElementInternals) {
			const root = apply(internalsRoot, this, []) as ShadowRoot | null;
			if (root) watch(root);
			return root;
		},
	});
}
// Markup entry points that bypass the string sinks wrapped below: declarative shadow roots
// (setHTMLUnsafe, parseHTMLUnsafe), the Sanitizer API's setHTML / parseHTML (a config may
// allow <link rel>), and XSLT (it builds elements from computed names).
for (const [proto, key] of [
	[Element.prototype, 'setHTMLUnsafe'],
	[W.ShadowRoot?.prototype, 'setHTMLUnsafe'],
	[Document, 'parseHTMLUnsafe'],
	[Element.prototype, 'setHTML'],
	[W.ShadowRoot?.prototype, 'setHTML'],
	[Document, 'parseHTML'],
	[W, 'XSLTProcessor'],
] as const) {
	try {
		if (proto) delete (proto as any)[key];
	} catch {
		// absent or not configurable
	}
}

// ---- Resource hints and declarative shadow roots ----------------------------------------
// <link rel=preconnect | dns-prefetch> act on insertion and no CSP directive governs them in
// Chrome: a widget could leak bits through DNS names. Only the rel tokens in SAFE_RELS ever
// reach a <link> here, by any path:
// - Markup: every string that reaches the HTML parser goes through `neutralise` first (the
//   initial HTML, document.write/writeln, innerHTML/outerHTML on elements and shadow roots,
//   insertAdjacentHTML, createContextualFragment, DOMParser, execCommand('insertHTML'): the
//   string sinks Trusted Types lists for TrustedHTML). It renames every <link> tag to an inert
//   void placeholder (<basefont data-genui-link>, allowed in <head> like <link>) that the frame
//   guard turns back into a <link> with the safe rel tokens only, and renames the
//   `shadowrootmode` attribute so that no declarative shadow root is ever attached. Both work
//   on the raw text, which cannot be bypassed: the tokenizer builds tag and attribute names
//   only from literal characters (ASCII-lowercased; no character references; NUL becomes
//   U+FFFD), so neither name can reach the tree without its letters in the source. (Parsing
//   first, e.g. with DOMParser, and serialising back would be open to differences between the
//   two parses: the scripting flag, the context element.) A name split across document.write
//   calls is cut by a space.
// - XML: entities can expand into markup the text does not show, so DOMParser results are
//   swept as well (an inert document: nothing there acts on its links).
// - DOM: every way to set a <link>'s rel (setAttribute/NS, setAttributeNode/NS, NamedNodeMap,
//   Attr value/nodeValue/textContent, the rel and relList properties) keeps the safe tokens.
// - Anchors: Chrome preconnects to an <a href>'s origin when the pointer is pressed on it
//   (not on hover), sandboxed subframe or not. Leaving the widget is blocked anyway (and stops
//   it), so http(s) hrefs of <a>/<area> (HTML or SVG) move to data-genui-href as soon as the
//   frame guard sees them: a press is a later task, and even an href set in a pointerdown
//   listener is seen first (a microtask checkpoint follows every listener). Fragment,
//   javascript:, blob:, data: and mailto: links stay.
const SAFE_RELS = new Set(['stylesheet', 'alternate', 'icon', 'shortcut']);
const safeRel = (value: string): string =>
	value
		.split(/[\t\n\f\r ]+/)
		.filter((t) => SAFE_RELS.has(t.toLowerCase()))
		.join(' ');
const LINK_TAG = /<(\/?)((?:[A-Za-z_][\w.-]*:)?)link(?=[\s/>]|$)/gi;
const DSD_ATTRIBUTE = /shadowrootmode/gi;
/** `html` with every <link> tag renamed to the placeholder and `shadowrootmode` to an inert name. */
function neutralise(html: string): string {
	return html
		.replace(LINK_TAG, (_, end: string, prefix: string) => (end ? `</${prefix}basefont` : `<${prefix}basefont data-genui-link=""`))
		.replace(DSD_ATTRIBUTE, (m) => `${m.slice(0, -1)}_`);
}
/** The end of what document.write passed on, to catch a name split across calls. */
let writeTail = '';
function neutraliseWrite(part: unknown): string {
	let s = neutralise(`${part}`);
	const joined = writeTail + s;
	for (const re of [/<\/?link(?=[\s/>]|$)/gi, /shadowrootmode/gi]) {
		for (let m = re.exec(joined); m; m = re.exec(joined)) {
			if (m.index < writeTail.length && m.index + m[0].length > writeTail.length) s = ` ${s}`;
		}
	}
	writeTail = (writeTail + s).slice(-24);
	return s;
}

const setAttr = Element.prototype.setAttribute;
const setAttrNS = Element.prototype.setAttributeNS;
const getAttr = Element.prototype.getAttribute;
const attrNames = Element.prototype.getAttributeNames;
const replaceWith = Element.prototype.replaceWith;
const createElementNS = Document.prototype.createElementNS;
const byTagNS = Document.prototype.getElementsByTagNameNS;
const ownerDocumentOf = getter(Node.prototype, 'ownerDocument')!;
const attrOwnerOf = getter(Attr.prototype, 'ownerElement')!;
const attrLocalNameOf = getter(Attr.prototype, 'localName')!;
const attrNamespaceOf = getter(Attr.prototype, 'namespaceURI')!;
const attrValue = Object.getOwnPropertyDescriptor(Attr.prototype, 'value')!;
const relListOf = getter(HTMLLinkElement.prototype, 'relList')!;

const removeAttr = Element.prototype.removeAttribute;
const getAttrNS = Element.prototype.getAttributeNS;
const removeAttrNS = Element.prototype.removeAttributeNS;
const XLINK = 'http://www.w3.org/1999/xlink';
/** An <a>/<area> (HTML or SVG) loses an href that would lead to a web page (see above). */
function unlink(el: Element): void {
	const name = isElement(el) ? apply(localNameOf, el, []) : '';
	if (name !== 'a' && name !== 'area') return;
	for (const [ns, get, remove] of [
		[null, () => apply(getAttr, el, ['href']), () => apply(removeAttr, el, ['href'])],
		[XLINK, () => apply(getAttrNS, el, [XLINK, 'href']), () => apply(removeAttrNS, el, [XLINK, 'href'])],
	] as const) {
		const v = get() as string | null;
		if (v === null || !isRemote(v)) continue;
		apply(setAttr, el, [ns ? 'data-genui-xlink-href' : 'data-genui-href', v]);
		remove();
	}
}
/** Whether a link URL is http(s) after resolution: relative and scheme-relative ones are too. */
function isRemote(v: string): boolean {
	const t = v.replace(/[\t\n\r]/g, '').trim();
	if (t === '' || t.startsWith('#')) return false;
	const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(t)?.[1].toLowerCase();
	return scheme === undefined || scheme === 'http' || scheme === 'https';
}

/** The placeholder of a parsed <link> becomes a real one with only its safe rel tokens. */
function restoreLink(ph: Element): void {
	const rel = safeRel(apply(getAttr, ph, ['rel']) ?? '');
	if (!rel) return; // a resource hint (or no rel): stays an inert placeholder
	const link = apply(createElementNS, apply(ownerDocumentOf, ph, []), [XHTML, 'link']) as Element;
	for (const name of apply(attrNames, ph, []) as string[]) {
		if (name !== 'rel' && name !== 'data-genui-link') apply(setAttr, link, [name, apply(getAttr, ph, [name])]);
	}
	apply(setAttr, link, ['rel', rel]);
	apply(replaceWith, ph, [link]);
}

/** Whether `a` is an Attr named rel (no namespace) and `owner` an HTML <link>. */
const isRelAttr = (a: unknown, owner: unknown): boolean => {
	try {
		return apply(nodeTypeOf, a, []) === 2 && apply(attrLocalNameOf, a, []) === 'rel' && apply(attrNamespaceOf, a, []) === null && isHtml(owner, 'link');
	} catch {
		return false;
	}
};
const cleanAttr = (a: Attr): void => void apply(attrValue.set!, a, [safeRel(apply(attrValue.get!, a, []))]);
const define = (proto: object, key: string, d: PropertyDescriptor) => Object.defineProperty(proto, key, { ...Object.getOwnPropertyDescriptor(proto, key), ...d });

Element.prototype.setAttribute = function (this: Element, name: string, value: string) {
	const n = `${name}`;
	if (n.length === 3 && n.toLowerCase() === 'rel' && isHtml(this, 'link')) value = safeRel(`${value}`);
	return apply(setAttr, this, [n, value]);
};
Element.prototype.setAttributeNS = function (this: Element, ns: string | null, qualified: string, value: string) {
	const q = `${qualified}`;
	if ((ns === null || ns === undefined || ns === '') && q.toLowerCase() === 'rel' && isHtml(this, 'link')) value = safeRel(`${value}`);
	return apply(setAttrNS, this, [ns, q, value]);
};
for (const key of ['setAttributeNode', 'setAttributeNodeNS'] as const) {
	const orig = Element.prototype[key];
	Element.prototype[key] = function (this: Element, a: Attr) {
		// An Attr still in use by another element makes the call throw: leave it alone.
		if (isRelAttr(a, this) && apply(attrOwnerOf, a, []) !== null && apply(attrOwnerOf, a, []) !== this) return apply(orig, this, [a]);
		if (isRelAttr(a, this)) cleanAttr(a);
		return apply(orig, this, [a]);
	};
}
/** NamedNodeMap → its element (a map exposes no owner; `attributes` is the only way to one). */
const mapOwners = new WeakMap<object, Element>();
const attributesOf = getter(Element.prototype, 'attributes')!;
define(Element.prototype, 'attributes', {
	get(this: Element) {
		const map = apply(attributesOf, this, []);
		mapOwners.set(map, this);
		return map;
	},
});
for (const key of ['setNamedItem', 'setNamedItemNS'] as const) {
	const orig = NamedNodeMap.prototype[key];
	NamedNodeMap.prototype[key] = function (this: NamedNodeMap, a: Attr) {
		const el = mapOwners.get(this);
		if (el && isRelAttr(a, el) && apply(attrOwnerOf, a, []) === null) cleanAttr(a);
		return apply(orig, this, [a]);
	};
}
// Changing an Attr in place changes its element's attribute.
for (const [proto, key] of [
	[Attr.prototype, 'value'],
	[Node.prototype, 'nodeValue'],
	[Node.prototype, 'textContent'],
] as const) {
	const set = Object.getOwnPropertyDescriptor(proto, key)!.set!;
	define(proto, key, {
		set(this: Node, v: unknown) {
			if (apply(nodeTypeOf, this, []) === 2 && isRelAttr(this, apply(attrOwnerOf, this, []))) v = safeRel(`${v ?? ''}`);
			apply(set, this, [v]);
		},
	});
}
const relSet = Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype, 'rel')!.set!;
define(HTMLLinkElement.prototype, 'rel', {
	set(this: HTMLLinkElement, v: unknown) {
		apply(relSet, this, [isHtml(this, 'link') ? safeRel(`${v}`) : v]);
	},
});
/** relList objects of links → their element; an edit is made on a detached copy first. */
const linkLists = new WeakMap<object, Element>();
define(HTMLLinkElement.prototype, 'relList', {
	get(this: HTMLLinkElement) {
		const list = apply(relListOf, this, []);
		linkLists.set(list, this);
		return list;
	},
});
const scratch = apply(createElementNS, document.implementation.createHTMLDocument(''), [XHTML, 'link']) as Element;
for (const key of ['add', 'toggle', 'replace'] as const) {
	const orig = DOMTokenList.prototype[key] as (...a: unknown[]) => unknown;
	(DOMTokenList.prototype as any)[key] = function (this: DOMTokenList, ...args: unknown[]) {
		const owner = linkLists.get(this);
		if (!owner) return apply(orig, this, args);
		const tokens = key === 'toggle' ? [`${args[0]}`, ...args.slice(1)] : args.map((a) => `${a}`);
		apply(setAttr, scratch, ['rel', apply(getAttr, owner, ['rel']) ?? '']);
		const result = apply(orig, apply(relListOf, scratch, []), tokens);
		apply(setAttr, owner, ['rel', safeRel(apply(getAttr, scratch, ['rel']) ?? '')]);
		return result;
	};
}
const tokenValueSet = Object.getOwnPropertyDescriptor(DOMTokenList.prototype, 'value')!.set!;
define(DOMTokenList.prototype, 'value', {
	set(this: DOMTokenList, v: unknown) {
		const owner = linkLists.get(this);
		if (owner) apply(setAttr, owner, ['rel', safeRel(`${v}`)]);
		else apply(tokenValueSet, this, [v]);
	},
});

// The HTML string sinks.
for (const [proto, keys] of [
	[Element.prototype, ['innerHTML', 'outerHTML']],
	[W.ShadowRoot?.prototype, ['innerHTML']],
] as const) {
	for (const key of proto ? keys : []) {
		const set = Object.getOwnPropertyDescriptor(proto, key)!.set!;
		define(proto, key, {
			set(this: Element, v: unknown) {
				apply(set, this, [v === null ? '' : neutralise(`${v}`)]); // [LegacyNullToEmptyString]
			},
		});
	}
}
const insertAdjacentHTML = Element.prototype.insertAdjacentHTML;
Element.prototype.insertAdjacentHTML = function (this: Element, where: InsertPosition, html: string) {
	return apply(insertAdjacentHTML, this, [where, neutralise(`${html}`)]);
};
const contextualFragment = Range.prototype.createContextualFragment;
Range.prototype.createContextualFragment = function (this: Range, html: string) {
	return apply(contextualFragment, this, [neutralise(`${html}`)]);
};
const parseFromString = DOMParser.prototype.parseFromString;
DOMParser.prototype.parseFromString = function (this: DOMParser, text: string, type: DOMParserSupportedType) {
	const doc = apply(parseFromString, this, [neutralise(`${text}`), type]) as Document;
	for (const l of [...apply(byTagNS, doc, [XHTML, 'link'])]) apply(setAttr, l, ['rel', safeRel(apply(getAttr, l, ['rel']) ?? '')]);
	return doc;
};
const docWrite = Document.prototype.write;
const docWriteln = Document.prototype.writeln;
Document.prototype.write = function (this: Document, ...parts: unknown[]) {
	return apply(docWrite, this, parts.map(neutraliseWrite));
};
Document.prototype.writeln = function (this: Document, ...parts: unknown[]) {
	return apply(docWriteln, this, parts.map(neutraliseWrite));
};
const execCommand = Document.prototype.execCommand;
Document.prototype.execCommand = function (this: Document, command: string, ui?: boolean, value?: string) {
	const c = `${command}`;
	return apply(execCommand, this, c.toLowerCase() === 'inserthtml' && value !== undefined ? [c, ui, neutralise(`${value}`)] : [c, ui, value]);
};

const EVENT_NAME_RE = /^[a-z][a-z0-9_]{0,47}$/;
const SAFE_VALUE = /^[^;{}<>\\]{1,300}$/;
const SAFE_VAR = /^--[a-z0-9-]{1,32}$/;
const LIMIT_SET = 64 * 1024;
const LIMIT_SEND = 32 * 1024;

function onInit(e: MessageEvent): void {
	if (apply(sourceOf, e, []) !== parentWindow || apply(originOf, e, []) !== appOrigin) return;
	const d = apply(dataOf, e, []);
	const ports = apply(portsOf, e, []);
	if (!d || typeof d !== 'object' || d.t !== 'init' || nonce.length < 16 || d.nonce !== nonce || ports.length !== 1) return;
	removeEventListener('message', onInit);
	boot(d, ports[0]);
}
if (sandboxed && parentWindow !== W && appOrigin !== 'null') addEventListener('message', onInit);

const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

function themeCss(t: Theme): string {
	const decls = Object.entries(t.vars)
		.filter(([k, v]) => SAFE_VAR.test(k) && typeof v === 'string' && SAFE_VALUE.test(v))
		.map(([k, v]) => `${k}:${v};`)
		.join('');
	return `:root{${decls}color-scheme:${t.scheme === 'dark' ? 'dark' : 'light'}}`;
}

/** A JSON copy of `v` (functions, cycles, undefined → error) and its size in bytes. */
function jsonCopy(v: unknown): { value: Json; bytes: number } {
	const text = JSON.stringify(v);
	if (text === undefined) throw new TypeError('genui: not a JSON value');
	return { value: JSON.parse(text), bytes: new TextEncoder().encode(text).length };
}

function boot(init: any, port: MessagePort): void {
	const send = (m: unknown) => apply(postOnPort, port, [m]);
	const approved: string[] = Array.isArray(init.approved) ? init.approved.filter((o: unknown) => typeof o === 'string') : [];
	const narrow = narrowingPolicy(approved);

	// The narrowing policy first: from here on nothing loads but what the person approved.
	const meta = document.createElement('meta');
	meta.httpEquiv = 'Content-Security-Policy';
	meta.content = narrow;
	document.head.append(meta);
	send({ t: 'ready' });

	let data: Json = init.data ?? null;
	let theme: Theme = init.theme && typeof init.theme === 'object' ? init.theme : { scheme: 'light', vars: {} };
	let mode: string = init.mode ?? 'inline';
	let visible = init.visible !== false;
	const libs: string[] = Array.isArray(init.libs) ? init.libs.filter((n: unknown) => typeof n === 'string') : [];
	const dataListeners = new Set<(d: Json) => void>();
	const themeListeners = new Set<(t: ReturnType<typeof themeInfo>) => void>();
	const replies = new Map<number, (ok: boolean) => void>();
	const libReplies = new Map<number, (m: any) => void>();
	const apiReplies = new Map<number, (m: any) => void>();
	const libCache = new Map<string, Promise<any>>();
	let seq = 0;
	let themeStyle: HTMLStyleElement | null = null;

	function themeInfo() {
		const v = (k: string) => theme.vars[k] ?? '';
		return freeze({
			scheme: theme.scheme,
			dark: theme.scheme === 'dark',
			bg: v('--bg'),
			surface: v('--surface'),
			panel: v('--panel'),
			text: v('--text'),
			muted: v('--muted'),
			line: v('--line'),
			accent: v('--accent'),
			accentText: v('--accent-fg'),
			ok: v('--ok'),
			warn: v('--warn'),
			bad: v('--bad'),
			palette: freeze([1, 2, 3, 4, 5, 6].map((i) => v(`--c${i}`))),
			font: v('--font'),
			mono: v('--mono'),
		});
	}

	function applyTheme(): void {
		if (!themeStyle || !themeStyle.isConnected) {
			themeStyle = document.createElement('style');
			(document.head ?? document.documentElement).append(themeStyle);
		}
		themeStyle.textContent = themeCss(theme);
	}

	function applyMode(): void {
		const c = document.documentElement.classList;
		c.toggle('expanded', mode !== 'inline');
		c.toggle('fullscreen', mode === 'fullscreen');
		resize();
		requestAnimationFrame(() => dispatchEvent(new Event('genui:layout')));
	}

	let lastHeight = -1;
	let resizeQueued = false;
	function resize(): void {
		if (resizeQueued) return;
		resizeQueued = true;
		requestAnimationFrame(() => {
			resizeQueued = false;
			const h = Math.ceil(document.documentElement.getBoundingClientRect().height);
			if (h !== lastHeight) (lastHeight = h), send({ t: 'resize', h });
		});
	}

	const request = (m: Record<string, unknown>) =>
		new Promise<boolean>((resolve) => {
			const id = ++seq;
			replies.set(id, resolve);
			send({ ...m, id });
		});

	port.onmessage = (e: MessageEvent) => {
		const m = apply(dataOf, e, []);
		if (!m || typeof m !== 'object') return;
		switch (m.t) {
			case 'data':
				data = m.data ?? null;
				for (const fn of [...dataListeners]) {
					try {
						fn(data);
					} catch (err) {
						reportError(err);
					}
				}
				return;
			case 'theme':
				if (m.theme && typeof m.theme === 'object') {
					theme = m.theme;
					applyTheme();
					const info = themeInfo();
					dispatchEvent(new Event('genui:theme'));
					for (const fn of [...themeListeners]) {
						try {
							fn(info);
						} catch (err) {
							reportError(err);
						}
					}
				}
				return;
			case 'mode':
				mode = m.mode === 'sheet' || m.mode === 'fullscreen' ? m.mode : 'inline';
				return applyMode();
			case 'ping':
				return send({ t: 'pong' });
			case 'visible':
				visible = !!m.visible;
				return void dispatchEvent(new Event('genui:visible'));
			case 'reply': {
				const r = replies.get(m.id);
				replies.delete(m.id);
				return r?.(!!m.ok);
			}
			case 'lib': {
				const r = libReplies.get(m.id);
				libReplies.delete(m.id);
				return r?.(m);
			}
			case 'api': {
				const r = apiReplies.get(m.id);
				apiReplies.delete(m.id);
				return r?.(m);
			}
		}
	};

	function lib(name: string): Promise<any> {
		name = String(name);
		if (!libs.includes(name)) return Promise.reject(new Error(`genui.lib: unknown library "${name}"; built in: ${libs.join(', ')}`));
		let p = libCache.get(name);
		if (!p) {
			p = new Promise((resolve, reject) => {
				const id = ++seq;
				libReplies.set(id, (m: any) => {
					if (!m.ok || typeof m.source !== 'string') return reject(new Error(`genui.lib("${name}"): ${m.error ?? 'not available'}`));
					// Runs as an inline classic script: allowed by 'unsafe-inline', no network.
					const s = document.createElement('script');
					s.text = m.source;
					(document.head ?? document.documentElement).append(s);
					s.remove();
					const api = W.GenUILib?.[name];
					if (api === undefined) reject(new Error(`genui.lib("${name}"): the library did not register`));
					else resolve(api);
				});
				send({ t: 'lib', id, name });
			});
			p.catch(() => libCache.delete(name));
			libCache.set(name, p);
		}
		return p;
	}

	const scenes = createScenes({ lib, theme: themeInfo, shown: () => visible });

	async function tex(root?: ParentNode): Promise<void> {
		const els = [...(root ?? document).querySelectorAll<HTMLElement>('.tex:not([data-tex-done])')];
		if (!els.length) return;
		const katex = await lib('katex');
		for (const el of els) {
			el.setAttribute('data-tex-done', '');
			try {
				katex.render(el.textContent ?? '', el, { throwOnError: false, displayMode: el.tagName === 'DIV' });
			} catch {
				// left as text
			}
		}
		resize();
	}

	function callApiRaw(
		reqPath: string,
		init?: { method?: string; query?: Record<string, string>; body?: unknown },
	): Promise<{ ok: boolean; status: number; body: Json | null; error?: string }> {
		if (typeof reqPath !== 'string' || !reqPath.trim()) {
			return Promise.reject(new TypeError('genui.api: path must be a non-empty string'));
		}
		const msg: Record<string, unknown> = { t: 'api', path: reqPath.trim() };
		if (init?.method) msg.method = String(init.method).toUpperCase();
		if (init?.query && typeof init.query === 'object') {
			const q: Record<string, string> = {};
			for (const [k, v] of Object.entries(init.query)) q[String(k)] = String(v);
			msg.query = q;
		}
		if (init?.body !== undefined) {
			const c = jsonCopy(init.body);
			if (c.bytes > 256 * 1024) return Promise.reject(new RangeError('genui.api: body larger than 256 KB'));
			msg.body = c.value;
		}
		return new Promise((resolve) => {
			const id = ++seq;
			const timer = setTimeout(() => {
				if (!apiReplies.delete(id)) return;
				resolve({ ok: false, status: 504, body: null, error: 'App API request timed out' });
			}, 20_000);
			apiReplies.set(id, (m: any) => {
				clearTimeout(timer);
				resolve({
					ok: !!m?.ok,
					status: typeof m?.status === 'number' ? m.status : m?.ok ? 200 : 500,
					body: m?.body ?? null,
					...(typeof m?.error === 'string' && m.error ? { error: m.error } : {}),
				});
			});
			send({ ...msg, id });
		});
	}

	const genui = freeze({
		/** The JSON the node's `data` prop holds (null when none). */
		get data() {
			return data;
		},
		/** Calls fn(data) when the page's state behind `data` changes. Returns unsubscribe. */
		onData(fn: (d: Json) => void) {
			if (typeof fn !== 'function') throw new TypeError('genui.onData(fn)');
			dataListeners.add(fn);
			return () => void dataListeners.delete(fn);
		},
		/** Writes ONE JSON value (≤ 64 KB) to the state path in the node's `bind` prop. */
		set(value: unknown): boolean {
			const c = jsonCopy(value);
			if (c.bytes > LIMIT_SET) throw new RangeError('genui.set: the value is larger than 64 KB');
			send({ t: 'set', v: c.value });
			return true;
		},
		/** Sends an event to the agent (a reply costs tokens): only right after the person
		 * interacted with this widget, at most 3 in a row and then one per 2 s. Resolves
		 * false when it was dropped. */
		send(name: string, payload?: Record<string, unknown>, label?: string): Promise<boolean> {
			if (typeof name !== 'string' || !EVENT_NAME_RE.test(name)) return Promise.reject(new TypeError('genui.send: name must match ^[a-z][a-z0-9_]{0,47}$'));
			const m: Record<string, unknown> = { t: 'send', name };
			if (payload !== undefined) {
				const c = jsonCopy(payload);
				if (!c.value || typeof c.value !== 'object' || Array.isArray(c.value)) return Promise.reject(new TypeError('genui.send: payload must be an object'));
				if (c.bytes > LIMIT_SEND) return Promise.reject(new RangeError('genui.send: payload larger than 32 KB'));
				m.payload = c.value;
			}
			if (typeof label === 'string' && label.trim()) m.label = label.trim().slice(0, 200);
			if (!userActive()) return Promise.resolve(false);
			return request(m);
		},
		/** The page's design tokens now: colors (palette = --c1…--c6), fonts, scheme. */
		theme: themeInfo,
		/** Calls fn(theme) when the page's theme changes (scheme, brand). Returns unsubscribe. */
		onTheme(fn: (t: ReturnType<typeof themeInfo>) => void) {
			if (typeof fn !== 'function') throw new TypeError('genui.onTheme(fn)');
			themeListeners.add(fn);
			return () => void themeListeners.delete(fn);
		},
		/** Tells the page the content height now (automatic on layout changes). */
		resize,
		/** Copies text to the clipboard (≤ 100 000 characters), on a click in this widget. */
		copy(text: string): Promise<boolean> {
			text = String(text);
			if (text.length > 100_000 || !userActive()) return Promise.resolve(false);
			return request({ t: 'copy', text });
		},
		/** Calls a zero-dependency Bun TypeScript endpoint in this app's `api/` folder (zero LLM tokens). */
		async api(reqPath: string, init?: { method?: string; query?: Record<string, string>; body?: unknown }): Promise<any> {
			const res = await callApiRaw(reqPath, init);
			if (!res.ok) {
				const err = new Error(res.error || (res.body && typeof res.body === 'object' && 'error' in res.body ? String((res.body as any).error) : `API ${res.status}`));
				(err as any).status = res.status;
				(err as any).body = res.body;
				throw err;
			}
			return res.body;
		},
		/** Same as genui.api(), returning { ok, status, body, error } without throwing on 4xx/5xx. */
		apiRaw: callApiRaw,
		/** A built-in library (no network): see genui.libs. */
		lib,
		libs: freeze([...libs]),
		/** Renders every .tex element (LaTeX) under root with KaTeX. */
		tex,
		/** Runs frame(t) on animation frames while el is on screen and the widget is shown. */
		loop: scenes.loop,
		three: scenes.three,
		physics: scenes.physics,
		model: scenes.model,
		/** 'inline' | 'sheet' | 'fullscreen' (also the html classes expanded / fullscreen). */
		get mode() {
			return mode;
		},
		/** False while the widget is scrolled away or the page is hidden. */
		get visible() {
			return visible;
		},
	});
	Object.defineProperty(W, 'genui', { value: genui, enumerable: true, writable: false, configurable: false });

	const classes = ['genui', mode !== 'inline' ? 'expanded' : '', mode === 'fullscreen' ? 'fullscreen' : ''].filter(Boolean).join(' ');
	const head =
		`<!doctype html><html class="${classes}"><head><meta charset="utf-8">` +
		(baseCsp ? `<meta http-equiv="Content-Security-Policy" content="${attr(baseCsp)}">` : '') +
		`<meta http-equiv="Content-Security-Policy" content="${attr(narrow)}">` +
		`<meta http-equiv="x-dns-prefetch-control" content="off">` +
		`<meta name="viewport" content="width=device-width, initial-scale=1"><style id="genui-kit">${kitCss}${baseCss}</style><style id="genui-theme">${themeCss(theme)}</style></head>`;
	const html = neutralise(typeof init.html === 'string' ? init.html : '');
	// A fragment goes into <body> (so its scripts see document.body, as in the reference
	// demo); a whole document keeps its own <html>/<head>/<body> (their attributes merge).
	const whole = /^\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype|html|head|body)\b/i.test(html);
	document.open();
	watch(document);
	apply(docWrite, document, [head + (whole ? '' : '<body>') + html]);
	document.close();
	themeStyle = document.getElementById('genui-theme') as HTMLStyleElement | null;

	addEventListener('keydown', (e) => (e as KeyboardEvent).key === 'Escape' && send({ t: 'key', key: 'Escape' }), true);
	installCopyButtons(genui.copy);
	const ro = new ResizeObserver(resize);
	ro.observe(document.documentElement);
	if (document.body) ro.observe(document.body);
	addEventListener('load', resize);
	document.fonts?.ready.then(resize, () => {});
	const loaded = () => {
		send({ t: 'loaded' });
		resize();
		if (document.querySelector('.tex')) tex().catch(reportError);
	};
	if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loaded, { once: true });
	else loaded();
}

const COPY_ICON =
	'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
const CHECK_ICON =
	'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';

/** The kit's copy buttons: <button data-copy="#id"> copies that element's value or text
 * through genui.copy; an empty one gets a copy icon. */
function installCopyButtons(copy: (text: string) => Promise<boolean>): void {
	const fillButton = (b: HTMLButtonElement) => {
		if (b.innerHTML.trim()) return;
		b.innerHTML = COPY_ICON;
		if (!b.getAttribute('aria-label')) b.setAttribute('aria-label', 'Copy');
	};
	const fillIn = (root: ParentNode) => {
		for (const b of root.querySelectorAll<HTMLButtonElement>('button[data-copy]')) fillButton(b);
	};
	fillIn(document);
	new MutationObserver((records) => {
		for (const r of records) {
			for (const node of r.addedNodes) {
				if (!(node instanceof Element)) continue;
				if (node.matches('button[data-copy]')) fillButton(node as HTMLButtonElement);
				if (node.childElementCount) fillIn(node);
			}
		}
	}).observe(document.documentElement, { childList: true, subtree: true });
	addEventListener('click', (e) => {
		const b = (e.target as Element | null)?.closest?.('button[data-copy]') as HTMLButtonElement | null;
		if (!b) return;
		let t: Element | null = null;
		try {
			t = document.querySelector(b.getAttribute('data-copy') ?? '');
		} catch {
			return;
		}
		if (!t) return;
		const text = ('value' in t && typeof (t as HTMLInputElement).value === 'string' && t.tagName !== 'BUTTON' ? (t as HTMLInputElement).value : (t.textContent ?? '')).trim();
		copy(text).then((ok) => {
			if (!ok) return;
			const old = b.innerHTML;
			b.innerHTML = b.textContent?.trim() && !old.includes('<svg') ? 'Copied' : CHECK_ICON;
			setTimeout(() => (b.innerHTML = old), 1200);
		});
	});
}
