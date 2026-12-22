// Pure parts of the widget sandbox: origins, the two CSP layers, the bridge's message
// validation, rate limits, the consent store and the widget/model prop specs.
import { describe, expect, test } from 'bun:test';
import { contentSecurityPolicy, widgetTestOrigins } from '../src/app/csp.ts';
import { validateDocument } from '../src/core/protocol.ts';
import { getComponent } from '../src/core/registry.ts';
import { getGuide, guideTopics } from '../src/core/guides.ts';
import { VENDOR_LIBS } from '../src/vendor/index.ts';
import { allowDomains, allowTestOrigins, checkExternal, isDomainAllowed, isWidgetOrigin, listAllowedDomains, onAllowedDomainsChange, revokeDomain, useWidgetPrefs } from '../src/widget/consent.ts';
import { STALE_MS, createFuse } from '../src/widget/fuse.ts';
import { WIDGET_LIMITS, checkPayload, clampHeight, floodGuard, parseFrameMessage, rateLimiter } from '../src/widget/messages.ts';
import { ORIGIN_RE, narrowingPolicy, widgetPolicy } from '../src/widget/policy.ts';
import { scanUrls } from '../src/widget/scan.ts';
import { mixColor } from '../src/widget/theme.ts';

describe('origins', () => {
	test('https origins only: lower case, no path, no wildcard, no credentials', () => {
		for (const ok of ['https://cdn.example.com', 'https://a.b-c.io:8443', 'https://localhost', 'https://x1.y2']) expect(ORIGIN_RE.test(ok)).toBe(true);
		for (const bad of [
			'http://cdn.example.com',
			'https://cdn.example.com/',
			'https://cdn.example.com/x.js',
			'https://*.example.com',
			'https://CDN.example.com',
			'https://user@example.com',
			'https://example.com;script-src *',
			'https://example.com https://evil.com',
			'https://-bad.com',
			'https://exa mple.com',
			'https://example.com:',
			'data:',
			'https:',
			'*',
			"'self'",
		]) {
			expect([bad, ORIGIN_RE.test(bad)]).toEqual([bad, false]);
			expect(isWidgetOrigin(bad)).toBe(false);
		}
	});

	test('checkExternal: at most five distinct https origins', () => {
		expect(checkExternal(['https://a.com', 'https://b.com'])).toBeNull();
		expect(checkExternal('https://a.com')).toContain('array');
		expect(checkExternal(['https://a.com', 'https://a.com'])).toContain('twice');
		expect(checkExternal(['http://a.com'])).toContain('not an https origin');
		expect(checkExternal(['https://a.com/lib.js'])).toContain('not an https origin');
		expect(checkExternal(['1', '2', '3', '4', '5', '6'].map((n) => `https://h${n}.com`))).toContain('more than 5');
	});

	test('loopback http origins only for tests, only when registered', () => {
		expect(isWidgetOrigin('http://127.0.0.1:48741')).toBe(false);
		allowTestOrigins(['http://127.0.0.1:48741', 'http://evil.com:80']);
		expect(isWidgetOrigin('http://127.0.0.1:48741')).toBe(true);
		expect(isWidgetOrigin('http://evil.com:80')).toBe(false);
		expect(isWidgetOrigin('http://127.0.0.1:48742')).toBe(false);
	});
});

describe('CSP layers', () => {
	test('production base: https: only, connect-src none, no frames, self only for the bootstrap script', () => {
		const base = contentSecurityPolicy('widget');
		expect(base).toBe(
			"default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: https:; style-src 'unsafe-inline' blob: https:; img-src data: blob: https:; font-src data: blob: https:; media-src data: blob: https:; connect-src 'none'; worker-src blob:; frame-src 'none'; base-uri 'none'; form-action 'none'",
		);
		expect(base).not.toContain('http://');
		expect(base).not.toContain('127.0.0.1');
	});

	test('narrowing: no https:, no self; approved origins only, connect-src stays none', () => {
		const none = narrowingPolicy([]);
		expect(none).not.toContain('https:');
		expect(none).not.toContain("'self'");
		expect(none).toContain("connect-src 'none'");
		const a = narrowingPolicy(['https://cdn.example.com']);
		expect(a).toContain("script-src 'unsafe-inline' 'unsafe-eval' blob: https://cdn.example.com;");
		expect(a).toContain("img-src data: blob: https://cdn.example.com;");
		expect(a).toContain("connect-src 'none'");
		// An "origin" that would inject directives is dropped, never pasted into the policy.
		const evil = narrowingPolicy(['https://a.com; report-uri https://evil.com', 'https:', "'unsafe-hashes'", '*']);
		expect(evil).toBe(narrowingPolicy([]));
	});

	test('the test-build flag accepts loopback origins only', () => {
		const before = process.env.GENUI_WIDGET_TEST_ORIGINS;
		try {
			process.env.GENUI_WIDGET_TEST_ORIGINS = 'http://127.0.0.1:48741 http://127.0.0.1:48742';
			expect(widgetTestOrigins()).toEqual(['http://127.0.0.1:48741', 'http://127.0.0.1:48742']);
			expect(contentSecurityPolicy('widget')).toContain('blob: https: http://127.0.0.1:48741 http://127.0.0.1:48742;');
			process.env.GENUI_WIDGET_TEST_ORIGINS = 'https://evil.com';
			expect(() => widgetTestOrigins()).toThrow('only http://127.0.0.1');
			process.env.GENUI_WIDGET_TEST_ORIGINS = 'http://127.0.0.1:1 *';
			expect(() => contentSecurityPolicy('widget')).toThrow();
		} finally {
			if (before === undefined) delete process.env.GENUI_WIDGET_TEST_ORIGINS;
			else process.env.GENUI_WIDGET_TEST_ORIGINS = before;
		}
		expect(widgetPolicy(['https:'], true)).toBe(contentSecurityPolicy('widget'));
	});
});

describe('bridge messages (frame → page)', () => {
	test('exact shapes are accepted', () => {
		expect(parseFrameMessage({ t: 'ready' })).toEqual({ t: 'ready' });
		expect(parseFrameMessage({ t: 'resize', h: 320 })).toEqual({ t: 'resize', h: 320 });
		expect(parseFrameMessage({ t: 'set', v: { a: [1, 'x', null] } })).toEqual({ t: 'set', v: { a: [1, 'x', null] } });
		expect(parseFrameMessage({ t: 'set', v: null })).toEqual({ t: 'set', v: null });
		expect(parseFrameMessage({ t: 'send', id: 1, name: 'check_answer', payload: { answer: 42 }, label: ' Checked ' })).toEqual({ t: 'send', id: 1, name: 'check_answer', payload: { answer: 42 }, label: 'Checked' });
		expect(parseFrameMessage({ t: 'copy', id: 2, text: 'hi' })).toEqual({ t: 'copy', id: 2, text: 'hi' });
		expect(parseFrameMessage({ t: 'lib', id: 3, name: 'three' })).toEqual({ t: 'lib', id: 3, name: 'three' });
		expect(parseFrameMessage({ t: 'key', key: 'Escape' })).toEqual({ t: 'key', key: 'Escape' });
	});

	test('anything else is dropped', () => {
		const bad: unknown[] = [
			null,
			'ready',
			[],
			{ t: 'eval', code: '1' },
			{ t: 'ready', extra: 1 },
			{ t: 'resize', h: Number.NaN },
			{ t: 'resize', h: -1 },
			{ t: 'resize', h: '300' },
			{ t: 'set' },
			{ t: 'set', v: () => 1 },
			{ t: 'set', v: 'x'.repeat(WIDGET_LIMITS.setBytes + 1) },
			{ t: 'set', v: { __proto__: null, toString: 1 }, x: 1 },
			{ t: 'send', id: 1, name: 'Bad-Name' },
			{ t: 'send', id: 1, name: '$message' },
			{ t: 'send', id: -1, name: 'ok' },
			{ t: 'send', id: 1.5, name: 'ok' },
			{ t: 'send', id: 1, name: 'ok', payload: [1, 2] },
			{ t: 'send', id: 1, name: 'ok', payload: { x: { bind: 'secret' } } },
			{ t: 'send', id: 1, name: 'ok', payload: { 'a b': 1 } },
			{ t: 'send', id: 1, name: 'ok', payload: { big: 'x'.repeat(WIDGET_LIMITS.sendBytes) } },
			{ t: 'send', id: 1, name: 'ok', label: 'x'.repeat(201) },
			{ t: 'copy', id: 1, text: 'x'.repeat(WIDGET_LIMITS.copyChars + 1) },
			{ t: 'copy', id: 1, text: 5 },
			{ t: 'lib', id: 1, name: '../app' },
			{ t: 'lib', id: 1, name: 'Three' },
			{ t: 'key', key: 'Enter' },
		];
		for (const m of bad) expect([m, parseFrameMessage(m)]).toEqual([m, null]);
	});

	test('payloads: no expression-shaped values (a dispatch would evaluate them)', () => {
		expect(checkPayload({ a: 1, b: { nested: { bind: 'x' } } })).toBe(true); // only top-level values are evaluated
		expect(checkPayload({ a: { bind: 'x' } })).toBe(false);
		expect(checkPayload({ a: { text: 'Hi {name}' } })).toBe(false);
		expect(checkPayload(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${i}`, i])))).toBe(false);
	});

	test('height is clamped to 60–1400 px', () => {
		expect([clampHeight(0), clampHeight(59.6), clampHeight(300.4), clampHeight(99999)]).toEqual([60, 60, 300, 1400]);
	});
});

describe('rate limits', () => {
	test('send: a burst of 3, then one per 2 s', () => {
		let now = 0;
		const r = rateLimiter(WIDGET_LIMITS.sendBurst, WIDGET_LIMITS.sendInterval, () => now);
		expect([r.take(), r.take(), r.take(), r.take()]).toEqual([true, true, true, false]);
		now += 1000;
		expect(r.take()).toBe(false);
		now += 1000;
		expect([r.take(), r.take()]).toEqual([true, false]);
		now += 60_000;
		expect([r.take(), r.take(), r.take(), r.take()]).toEqual([true, true, true, false]);
	});

	test('flood guard: N per rolling second', () => {
		let now = 0;
		const g = floodGuard(3, () => now);
		expect([g.allow(), g.allow(), g.allow(), g.allow()]).toEqual([true, true, true, false]);
		now = 1000;
		expect(g.allow()).toBe(true);
	});
});

describe('consent store', () => {
	test('always-allow is stored in the app prefs, listed, revocable, and notifies', () => {
		const prefs = new Map<string, string>();
		useWidgetPrefs({ getPref: (k) => prefs.get(k) ?? null, setPref: (k, v) => (v === null ? prefs.delete(k) : prefs.set(k, v)) });
		let changes = 0;
		const stop = onAllowedDomainsChange(() => changes++);
		expect(listAllowedDomains()).toEqual([]);
		allowDomains(['https://b.example', 'https://a.example', 'http://evil.example', 'https://a.example']);
		expect(listAllowedDomains()).toEqual(['https://a.example', 'https://b.example']);
		expect(isDomainAllowed('https://a.example')).toBe(true);
		expect(revokeDomain('https://a.example')).toBe(true);
		expect(revokeDomain('https://a.example')).toBe(false);
		expect(listAllowedDomains()).toEqual(['https://b.example']);
		revokeDomain('https://b.example');
		expect(prefs.size).toBe(0);
		expect(changes).toBe(3);
		stop();
	});

	test('a tampered pref is read defensively', () => {
		const prefs = new Map<string, string>([['widget.allowedOrigins', '["https://ok.example","javascript:alert(1)",5,"*"]']]);
		useWidgetPrefs({ getPref: (k) => prefs.get(k) ?? null, setPref: () => {} });
		expect(listAllowedDomains()).toEqual(['https://ok.example']);
		prefs.set('widget.allowedOrigins', '{not json');
		expect(listAllowedDomains()).toEqual([]);
	});
});

describe('components and guide', () => {
	const doc = (node: object) => ({ version: 1, id: 'd', revision: 1, root: { id: 'root', type: 'column', children: [{ id: 'w', ...node }] } });
	const errors = (node: object) => {
		const r = validateDocument(doc(node), { lookup: getComponent });
		return r.ok ? [] : r.errors;
	};

	test('widget: html required and literal, external validated at document time', () => {
		expect(errors({ type: 'widget', html: '<p>x</p>', data: { a: 1 }, bind: 'out', external: ['https://cdn.example.com'], height: 'md', title: 'T' })).toEqual([]);
		expect(errors({ type: 'widget' }).join()).toContain('missing required prop "html"');
		expect(errors({ type: 'widget', html: { bind: 'h' } }).join()).toContain('does not accept expressions');
		expect(errors({ type: 'widget', html: 'x', external: ['http://cdn.example.com'] }).join()).toContain('not an https origin');
		expect(errors({ type: 'widget', html: 'x', external: { bind: 'o' } }).join()).toContain('does not accept expressions');
		expect(errors({ type: 'widget', html: 'x', bind: '$busy' }).join()).toContain('read-only');
		expect(errors({ type: 'widget', html: 'x', style: 'color:red' }).join()).toContain('unknown prop');
	});

	test('model: src is a URL, data base64 text, color from the palette', () => {
		expect(errors({ type: 'model', src: '/app/models/a.glb', color: 'parts', caption: 'c', title: 't' })).toEqual([]);
		expect(errors({ type: 'model', src: 'javascript:alert(1)' }).join()).toContain('not an allowed URL');
		expect(errors({ type: 'model', data: { bind: 'file.base64' } })).toEqual([]);
		expect(errors({ type: 'model', color: '#ff0000' }).join()).toContain('must be one of');
	});

	test('guide topic "widget" lists the built-in libraries and the rules', async () => {
		expect(guideTopics().some((t) => t.topic === 'widget')).toBe(true);
		const text = (await getGuide('widget'))!;
		for (const name of Object.keys(VENDOR_LIBS)) expect(text).toContain(`- ${name}: `);
		for (const s of ['genui.send', 'genui.set', 'external', 'NO network', 'webacp', 'When NOT to use one']) expect(text).toContain(s);
	});

	test('scanUrls groups the URLs a widget mentions by origin', () => {
		const found = scanUrls('<script src="https://cdn.example.com/a.js"></script><img src="https://img.example.org/x.png?y=1">import("https://cdn.example.com/b.mjs")');
		expect(found.get('https://cdn.example.com')).toEqual(['https://cdn.example.com/a.js', 'https://cdn.example.com/b.mjs']);
		expect(found.get('https://img.example.org')).toEqual(['https://img.example.org/x.png?y=1']);
	});

	test('theme colors mix in hex (three.js needs plain colors)', () => {
		expect(mixColor('#ffffff', '#000000', 0.5)).toBe('#808080');
		expect(mixColor('var(--x)', '#000', 0.1)).toContain('color-mix');
	});
});

describe('a widget that stopped its page does not start by itself (fuse.ts)', () => {
	const LOOP = '<script>for (;;) {}</script>';
	/** One browser: its storage and its clock; `page(tab)` loads the app in a tab. */
	function browser() {
		const kept = new Map<string, string>();
		const prefs = { getPref: (k: string) => kept.get(k) ?? null, setPref: (k: string, v: string | null) => void (v === null ? kept.delete(k) : kept.set(k, v)) };
		const b = { now: 1_000_000, kept, page: (tab: string) => createFuse(prefs, tab, () => b.now) };
		return b;
	}

	test('the page froze: after a reload, and in a new tab later, it waits; other widgets do not', () => {
		const b = browser();
		b.page('one').run(LOOP); // and nothing more: the page never gets to run a line again
		expect(b.page('one').blown(LOOP)).toBe(true);
		expect(b.page('one').blown('<p>fine</p>')).toBe(false);
		b.now += STALE_MS;
		expect(b.page('two').blown(LOOP)).toBe(true);
	});

	test('a page that was left or hidden, and a widget that ended, leave nothing', () => {
		const b = browser();
		const page = b.page('one');
		page.run(LOOP);
		page.lift();
		expect(b.kept.size).toBe(0);
		page.mark(); // shown again
		expect(b.page('one').blown(LOOP)).toBe(true);
		page.lift();
		const other = b.page('one');
		other.run('<p>a</p>').end();
		expect(b.kept.size).toBe(0);
	});

	test('running well in another tab, or twice in this page, is no reason to wait', () => {
		const b = browser();
		const page = b.page('one');
		const first = page.run('<p>a</p>');
		expect(page.blown('<p>a</p>')).toBe(false);
		const second = page.run('<p>a</p>');
		first.end();
		b.now += STALE_MS * 5;
		second.beat();
		b.now += STALE_MS - 1;
		expect(b.page('two').blown('<p>a</p>')).toBe(false);
		second.end();
		second.beat(); // a late answer brings nothing back
		expect(b.kept.size).toBe(0);
	});

	test('a widget that was stopped because it hung keeps its mark until it ran well', () => {
		const b = browser();
		const page = b.page('one');
		page.run(LOOP).end(true);
		expect(page.blown(LOOP)).toBe(true);
		page.lift();
		expect(b.page('one').blown(LOOP)).toBe(true);
		page.run(LOOP).end();
		expect(page.blown(LOOP)).toBe(false);
	});

	test('storage that holds something else, or a great many marks, does no harm', () => {
		const b = browser();
		for (const bad of ['[]', 'null', '7', '{', '{"x":null}']) {
			b.kept.set('running', bad);
			expect(b.page('one').blown(LOOP)).toBe(false);
			b.page('one').run(LOOP).end();
		}
		b.kept.clear();
		for (let i = 0; i < 80; i++) (b.now++, b.page('one').run(`<p>${i}</p>`));
		expect(Object.keys(JSON.parse(b.kept.get('running')!)).length).toBe(50);
		expect(b.page('one').blown('<p>79</p>')).toBe(true);
		expect(b.page('one').blown('<p>0</p>')).toBe(false);
	});
});
