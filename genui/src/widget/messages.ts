// The bridge protocol between a widget frame and the page, and the page-side
// validation of everything the frame sends. The frame runs agent-written code, so
// every message is untrusted: exact shapes, sizes and names, or it is dropped.
import { EVENT_NAME_RE, type Json, type JsonObject, LABEL_MAX, checkJson, isExpr, isPlainObject } from '../core/protocol.ts';

export const WIDGET_LIMITS = {
	/** genui.set: the value as JSON. */
	setBytes: 64 * 1024,
	/** genui.send: the payload as JSON. */
	sendBytes: 32 * 1024,
	/** genui.copy: characters. */
	copyChars: 100_000,
	/** genui.api: request body as JSON. */
	apiBytes: 256 * 1024,
	/** Frame height in the conversation, px. */
	minHeight: 60,
	maxHeight: 1400,
	/** Messages per second a frame may send before the rest of that second is dropped. */
	messagesPerSecond: 120,
	/** genui.send: burst and refill (one more every `sendInterval` ms). */
	sendBurst: 3,
	sendInterval: 2000,
	/** genui.copy: burst and refill. */
	copyBurst: 5,
	copyInterval: 1000,
	/** genui.api: burst and refill (zero-token local Bun endpoints). */
	apiBurst: 30,
	apiInterval: 500,
	/** The bootstrap must answer the init message within this time. */
	bootMs: 5000,
	/** A live frame that does not answer the heartbeat for this long is stopped. */
	hangMs: 12_000,
} as const;

/** Frame → page. `id` ties a request to its reply. */
export type FromFrame =
	| { t: 'ready' }
	| { t: 'loaded' }
	| { t: 'pong' }
	| { t: 'resize'; h: number }
	| { t: 'set'; v: Json }
	| { t: 'send'; id: number; name: string; payload?: JsonObject; label?: string }
	| { t: 'copy'; id: number; text: string }
	| { t: 'lib'; id: number; name: string }
	| { t: 'api'; id: number; path: string; method?: string; query?: Record<string, string>; body?: Json }
	| { t: 'key'; key: 'Escape' };

export type WidgetMode = 'inline' | 'sheet' | 'fullscreen';

export interface WidgetTheme {
	scheme: 'light' | 'dark';
	/** Kit variable name (--bg, --text, --c1…) → CSS value. */
	vars: Record<string, string>;
}

/** Page → frame, over the private port (the init message alone goes through window.postMessage). */
export type ToFrame =
	| { t: 'data'; data: Json | null }
	| { t: 'theme'; theme: WidgetTheme }
	| { t: 'mode'; mode: WidgetMode }
	| { t: 'visible'; visible: boolean }
	| { t: 'ping' }
	| { t: 'reply'; id: number; ok: boolean }
	| { t: 'lib'; id: number; ok: true; source: string }
	| { t: 'lib'; id: number; ok: false; error: string }
	| { t: 'api'; id: number; ok: boolean; status: number; body?: Json; error?: string };

export interface InitMessage {
	t: 'init';
	nonce: string;
	html: string;
	title: string;
	data: Json | null;
	theme: WidgetTheme;
	/** Origins the person approved for this widget (validated again in the frame). */
	approved: string[];
	mode: WidgetMode;
	visible: boolean;
	/** Names `genui.lib()` accepts (VENDOR_LIBS). */
	libs: string[];
}

const LIB_RE = /^[a-z][a-z0-9-]{0,31}$/;
const KEY_RE = /^[A-Za-z0-9_-]{1,64}$/;

function bytes(v: unknown): number {
	try {
		const s = JSON.stringify(v);
		return s === undefined ? Infinity : new TextEncoder().encode(s).length;
	} catch {
		return Infinity;
	}
}

const isId = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 2 ** 31;
const only = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).every((k) => keys.includes(k));

/** A widget's genui.send payload: a plain object (≤ 64 keys) of JSON values, none of them
 * expression-shaped (a dispatch payload evaluates expressions against state). */
export function checkPayload(p: unknown): p is JsonObject {
	if (!isPlainObject(p) || Object.keys(p).length > 64) return false;
	for (const [k, v] of Object.entries(p)) if (!KEY_RE.test(k) || isExpr(v)) return false;
	return checkJson(p, 'payload', []) && bytes(p) <= WIDGET_LIMITS.sendBytes;
}

/** The message as a typed value, or null when it is not exactly one of FromFrame. */
export function parseFrameMessage(m: unknown): FromFrame | null {
	if (!isPlainObject(m) || typeof m.t !== 'string') return null;
	switch (m.t) {
		case 'ready':
		case 'loaded':
		case 'pong':
			return only(m, ['t']) ? { t: m.t } : null;
		case 'resize':
			return only(m, ['t', 'h']) && typeof m.h === 'number' && Number.isFinite(m.h) && m.h >= 0 && m.h < 1e6 ? { t: 'resize', h: m.h } : null;
		case 'set':
			return only(m, ['t', 'v']) && 'v' in m && checkJson(m.v, 'value', []) && bytes(m.v) <= WIDGET_LIMITS.setBytes ? { t: 'set', v: m.v as Json } : null;
		case 'send': {
			if (!only(m, ['t', 'id', 'name', 'payload', 'label']) || !isId(m.id) || typeof m.name !== 'string' || !EVENT_NAME_RE.test(m.name)) return null;
			if (m.payload !== undefined && !checkPayload(m.payload)) return null;
			if (m.label !== undefined && (typeof m.label !== 'string' || m.label.length > LABEL_MAX)) return null;
			const out: FromFrame = { t: 'send', id: m.id, name: m.name };
			if (m.payload !== undefined) out.payload = m.payload as JsonObject;
			if (typeof m.label === 'string' && m.label.trim()) out.label = m.label.trim();
			return out;
		}
		case 'copy':
			return only(m, ['t', 'id', 'text']) && isId(m.id) && typeof m.text === 'string' && m.text.length <= WIDGET_LIMITS.copyChars ? { t: 'copy', id: m.id, text: m.text } : null;
		case 'lib':
			return only(m, ['t', 'id', 'name']) && isId(m.id) && typeof m.name === 'string' && LIB_RE.test(m.name) ? { t: 'lib', id: m.id, name: m.name } : null;
		case 'api': {
			if (!only(m, ['t', 'id', 'path', 'method', 'query', 'body']) || !isId(m.id)) return null;
			if (typeof m.path !== 'string' || !m.path.trim() || m.path.length > 256) return null;
			if (m.method !== undefined && (typeof m.method !== 'string' || !/^[A-Za-z]{3,12}$/.test(m.method))) return null;
			let query: Record<string, string> | undefined;
			if (m.query !== undefined) {
				if (!isPlainObject(m.query) || Object.keys(m.query).length > 32) return null;
				query = {};
				for (const [k, v] of Object.entries(m.query)) {
					if (!KEY_RE.test(k) || typeof v !== 'string' || v.length > 1024) return null;
					query[k] = v;
				}
			}
			if (m.body !== undefined && (!checkJson(m.body, 'api.body', []) || bytes(m.body) > WIDGET_LIMITS.apiBytes)) return null;
			const out: FromFrame = { t: 'api', id: m.id, path: m.path.trim() };
			if (typeof m.method === 'string') out.method = m.method.toUpperCase();
			if (query) out.query = query;
			if (m.body !== undefined) out.body = m.body as Json;
			return out;
		}
		case 'key':
			return only(m, ['t', 'key']) && m.key === 'Escape' ? { t: 'key', key: 'Escape' } : null;
		default:
			return null;
	}
}

/** Height the page gives a frame that asked for `h` px. */
export function clampHeight(h: number): number {
	return Math.round(Math.min(WIDGET_LIMITS.maxHeight, Math.max(WIDGET_LIMITS.minHeight, h)));
}

/** A token bucket: `burst` at once, then one more every `interval` ms. */
export function rateLimiter(burst: number, interval: number, now: () => number = () => performance.now()) {
	let tokens = burst;
	let last = now();
	return {
		take(): boolean {
			const t = now();
			tokens = Math.min(burst, tokens + (t - last) / interval);
			last = t;
			if (tokens < 1) return false;
			tokens -= 1;
			return true;
		},
	};
}

/** At most `max` events per rolling second (a flood guard for all frame messages). */
export function floodGuard(max: number, now: () => number = () => performance.now()) {
	let start = now();
	let count = 0;
	return {
		allow(): boolean {
			const t = now();
			if (t - start >= 1000) (start = t), (count = 0);
			return ++count <= max;
		},
	};
}
