// app.json: strict validation with readable errors, the three example apps, and
// the Content-Security-Policy the build derives from a config.
import { describe, expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { contentSecurityPolicy, hostHeaders, withCsp } from '../src/app/csp.ts';
import { type AppConfig, configWarnings, loadApp, localized, sub3Sites, suggestionPrompt, validateConfig } from '../src/app/config.ts';

const fileFetch = (async (input: URL | string) => {
	const file = Bun.file(fileURLToPath(input));
	return (await file.exists()) ? new Response(file) : new Response(null, { status: 404 });
}) as typeof fetch;

const minimal = { id: 'demo', brand: { name: 'Demo' } };
const valid = (raw: unknown): AppConfig => {
	const r = validateConfig(raw);
	if (!r.ok) throw new Error(r.errors.join('\n'));
	return r.value;
};
const errors = (raw: unknown) => {
	const r = validateConfig(raw);
	return r.ok ? [] : r.errors;
};

describe('validateConfig', () => {
	test('defaults', () => {
		expect(valid(minimal)).toEqual({
			id: 'demo',
			brand: { name: 'Demo', logo: undefined, favicon: undefined, primaryColor: undefined, accentColor: undefined },
			appearance: { mode: 'system' },
			locale: 'auto',
			agent: { relay: undefined, relays: [], agent: undefined, instructions: undefined, sub3: 'https://sub3.dev' },
			allowedOrigins: [],
			capabilities: {},
			account: undefined,
			chat: undefined,
			tasks: [],
		});
	});

	test('every mistake is reported with its location', () => {
		const e = errors({
			id: 'Bad Id',
			brand: { name: '', primaryColor: 'blue', logo: 'javascript:alert(1)' },
			agent: { relay: 'http://relay.example.com', e2e: 'yes' },
			allowedOrigins: ['https://cdn.example.com/', 'http://x.example'],
			capabilities: { 'account.x': { url: 'ftp://x' }, ok: { url: '/api/ok', auth: true } },
			chat: { suggestions: 'no' },
			colour: 1,
		});
		for (const part of ['id:', 'brand.name', 'brand.primaryColor', 'brand.logo', 'agent.relay', 'agent.e2e', 'allowedOrigins[0]', 'allowedOrigins[1]', 'capabilities.account.x', 'capabilities.account.x.url', 'capabilities.ok.auth', 'chat.suggestions', 'unknown field "colour"']) {
			expect(e.some((m) => m.includes(part))).toBe(true);
		}
	});

	test('urls: https or this origin; local relays and sites only on this machine', () => {
		expect(valid({ ...minimal, agent: { relay: 'ws://localhost:48401' } }).agent.relay).toBe('ws://localhost:48401');
		expect(valid({ ...minimal, agent: { relay: 'wss://relay.example.com/' } }).agent.relay).toBe('wss://relay.example.com');
		expect(errors({ ...minimal, agent: { relay: 'ws://relay.example.com' } }).length).toBe(1);
		// The page talks to <relay>/v1/…: a path would be dropped, so it is an error, not a silent change.
		expect(errors({ ...minimal, agent: { relay: 'wss://relay.example.com/webacp' } })).toEqual([
			'agent.relay: must be only an origin, without a path, query or "#" (the page connects to wss://relay.example.com/v1/…): "wss://relay.example.com"',
		]);
		expect(errors({ ...minimal, agent: { relay: 'wss://relay.example.com?x=1' } }).length).toBe(1);
		expect(valid({ ...minimal, capabilities: { save: { url: 'https://api.example.com/save' } } }).capabilities.save.url).toBe('https://api.example.com/save');
		expect(errors({ ...minimal, capabilities: { save: { url: '//evil.example/x' } } }).length).toBe(1);
		expect(errors({ ...minimal, brand: { name: 'x', logo: '../secret.svg' } }).length).toBe(1);
		expect(valid({ ...minimal, brand: { name: 'x', logo: 'https://cdn.example.com/l.svg' } }).brand.logo).toBe('https://cdn.example.com/l.svg');
	});

	test('agent.relays: more relays the app allows, origins only, no repeats', () => {
		const a = valid({ ...minimal, agent: { relay: 'wss://r1.example.com', relays: ['wss://r2.example.com', 'ws://localhost:9'] } }).agent;
		expect([a.relay, a.relays]).toEqual(['wss://r1.example.com', ['wss://r2.example.com', 'ws://localhost:9']]);
		expect(valid({ ...minimal, agent: { relays: ['wss://r2.example.com/'] } }).agent.relays).toEqual(['wss://r2.example.com']);
		const e = errors({ ...minimal, agent: { relays: ['wss://relay.webacp.dev', 'https://x.example', 'wss://r.example.com/p', 'wss://a.example.com', 'wss://a.example.com'] } });
		expect(e.map((m) => m.split(':')[0])).toEqual(['agent.relays[0]', 'agent.relays[1]', 'agent.relays[2]', 'agent.relays[4]']);
		expect(errors({ ...minimal, agent: { relays: 'wss://r.example.com' } }).length).toBe(1);
		expect(errors({ ...minimal, agent: { relays: Array.from({ length: 9 }, (_, i) => `wss://r${i}.example.com`) } }).length).toBe(1);
	});

	test('account', () => {
		const a = valid({ ...minimal, account: { provider: 'sub3', product: 'acme/app', sandbox: true, gate: 'subscription', minLevel: 2 } }).account;
		expect(a).toEqual({ provider: 'sub3', product: 'acme/app', sandbox: true, site: undefined, gate: 'subscription', minLevel: 2, lang: 'auto' });
		expect(errors({ ...minimal, account: { provider: 'stripe', product: 'Acme', gate: 'paid' } }).length).toBe(3);
	});

	test('account: sign in first by default; none and subscription stay available', () => {
		expect(valid({ ...minimal, account: { provider: 'sub3', product: 'acme/app' } }).account!.gate).toBe('login');
		expect(valid({ ...minimal, account: { provider: 'sub3', product: 'acme/app', gate: 'none' } }).account!.gate).toBe('none');
		expect(valid({ ...minimal, account: { provider: 'sub3', product: 'acme/app', gate: 'subscription' } }).account!.gate).toBe('subscription');
	});

	test('warnings: the sub3 demo product and the sandbox must be replaced before going live', () => {
		expect(configWarnings(valid(minimal))).toEqual([]);
		expect(configWarnings(valid({ ...minimal, account: { provider: 'sub3', product: 'acme/app' } }))).toEqual([]);
		const w = configWarnings(valid({ ...minimal, account: { provider: 'sub3', product: 'sub3/test-item', sandbox: true } }));
		expect(w.length).toBe(2);
		expect(w[0]).toContain('sub3/test-item');
		expect(w[1]).toContain('sandbox');
	});

	test('warnings: domain instructions longer than a WebACP computer keeps as rules (16000 code points)', () => {
		const app = valid({ ...minimal, agent: { instructions: 'Be kind.' } });
		const withText = (text: string) => ({ ...app, agent: { ...app.agent, instructions: text } });
		expect(configWarnings(withText('😀'.repeat(16_000)))).toEqual([]); // code points, not UTF-16 units
		expect(configWarnings(withText('./instructions.md'))).toEqual([]); // a path, not loaded yet
		const [w] = configWarnings(withText('x'.repeat(16_001)));
		expect(w).toContain('16001 characters');
		expect(w).toContain('16000');
	});

	test('chat: greeting, placeholder and suggestions take one text or {en, zh}', () => {
		const chat = valid({
			...minimal,
			chat: {
				greeting: 'Hi',
				placeholder: { en: 'Ask me', zh: '问我吧' },
				suggestions: [{ text: { en: 'Plan', zh: '计划' }, prompt: { en: 'Make a plan', zh: '帮我做个计划' } }, { text: 'Same everywhere', prompt: { zh: '只有中文' } }, 'Plain'],
			},
		}).chat!;
		expect(chat.greeting).toBe('Hi');
		expect(chat.placeholder).toEqual({ en: 'Ask me', zh: '问我吧' });
		expect(chat.suggestions).toEqual([{ text: { en: 'Plan', zh: '计划' }, prompt: { en: 'Make a plan', zh: '帮我做个计划' } }, { text: 'Same everywhere', prompt: { zh: '只有中文' } }, { text: 'Plain' }]);
		expect(valid({ ...minimal, chat: { placeholder: 'One for all' } }).chat!.placeholder).toBe('One for all');
		expect(valid({ ...minimal, chat: { placeholder: { zh: '只有中文' } } }).chat!.placeholder).toEqual({ zh: '只有中文' });
	});

	test('chat.folder: the app\'s own folder by default, or a project the person chooses', () => {
		expect(valid({ ...minimal, chat: {} }).chat!.folder).toBeUndefined();
		expect(valid({ ...minimal, chat: { folder: 'app' } }).chat!.folder).toBeUndefined();
		expect(valid({ ...minimal, chat: { folder: 'project' } }).chat!.folder).toBe('project');
		expect(errors({ ...minimal, chat: { folder: '~/code' } })).toHaveLength(1);
	});

	test('chat.programKeys: keys for programs on by default, off with false, only a boolean', () => {
		expect(valid({ ...minimal, chat: {} }).chat!.programKeys).toBe(true);
		expect(valid({ ...minimal, chat: { programKeys: false } }).chat!.programKeys).toBe(false);
		expect(valid({ ...minimal, chat: { programKeys: true } }).chat!.programKeys).toBe(true);
		expect(errors({ ...minimal, chat: { programKeys: 'no' } })).toEqual(['chat.programKeys: must be true or false']);
		// No `chat` at all: the page's default (on), as main.ts reads it.
		expect(valid(minimal).chat?.programKeys).toBeUndefined();
	});

	test('chat: wrong shapes are refused, naming the field', () => {
		const e = errors({
			...minimal,
			chat: {
				placeholder: { en: 'x'.repeat(201), fr: 'Bonjour' },
				suggestions: [{ text: {} }, { text: { en: 'ok' }, prompt: 5 }, { text: { zh: 'x'.repeat(121) } }, { text: ['a'] }, { prompt: { en: 'no text' } }],
			},
		});
		expect(e).toEqual([
			'chat.placeholder: unknown field "fr" (expected en, zh)',
			'chat.placeholder.en: must be a non-empty string of at most 200 characters',
			'chat.placeholder: must be a text, or {"en": …, "zh": …} with at least one of them',
			'chat.suggestions[0].text: must be a text, or {"en": …, "zh": …} with at least one of them',
			'chat.suggestions[1].prompt: must be a text, or {"en": …, "zh": …} with at least one of them',
			'chat.suggestions[2].text.zh: must be a non-empty string of at most 120 characters',
			'chat.suggestions[2].text: must be a text, or {"en": …, "zh": …} with at least one of them',
			'chat.suggestions[3].text: must be a text, or {"en": …, "zh": …} with at least one of them',
			'chat.suggestions[4].text: is required (≤ 120 characters)',
		]);
		expect(errors({ ...minimal, chat: { greeting: { en: 'x'.repeat(301) } } })).toEqual([
			'chat.greeting.en: must be a non-empty string of at most 300 characters',
			'chat.greeting: must be a text, or {"en": …, "zh": …} with at least one of them',
		]);
	});

	test('chat texts: the current language, else the other; a prompt falls back to its text in the same language', () => {
		expect(localized('Hi', 'zh')).toBe('Hi');
		expect(localized({ en: 'Hi', zh: '你好' }, 'zh')).toBe('你好');
		expect(localized({ en: 'Hi' }, 'zh')).toBe('Hi');
		expect(localized({ zh: '你好' }, 'en')).toBe('你好');
		expect(localized(undefined, 'en')).toBeUndefined();
		const both = { text: { en: 'Plan', zh: '计划' }, prompt: { en: 'Make a plan' } };
		expect(suggestionPrompt(both, 'en')).toBe('Make a plan');
		expect(suggestionPrompt(both, 'zh')).toBe('计划');
		expect(suggestionPrompt({ text: { en: 'Plan' }, prompt: { zh: '帮我做个计划' } }, 'en')).toBe('Plan');
		expect(suggestionPrompt({ text: { en: 'Plan' } }, 'zh')).toBe('Plan');
		expect(suggestionPrompt({ text: 'Plan', prompt: 'Make a plan' }, 'zh')).toBe('Make a plan');
	});

	test('the old stage shell options are refused with a pointer to "chat"', () => {
		const e = errors({ ...minimal, home: './home.json', shell: { composer: true } });
		expect(e.length).toBe(2);
		expect(e[0]).toContain('home: is no longer supported');
		expect(e[0]).toContain('"chat"');
		expect(e[1]).toContain('shell: is no longer supported');
	});
});

describe('the example apps', () => {
	const dir = new URL('../examples/', import.meta.url);
	const apps = readdirSync(dir);
	test('there are four', () => expect(apps.sort()).toEqual(['language', 'marketing', 'memory', 'readback']));
	for (const name of apps) {
		test(`${name}: config, instructions and the chat section are valid`, async () => {
			const r = await loadApp(new URL(`${name}/`, dir), fileFetch);
			expect(r.ok ? [] : r.errors).toEqual([]);
			if (!r.ok) return;
			expect(r.value.chat?.greeting).toBeDefined();
			expect(r.value.chat!.suggestions.length).toBeGreaterThanOrEqual(3);
			expect(r.value.chat!.suggestions.every((s) => s.icon)).toBe(true);
			// Every text the person sees comes in both languages.
			const both = (v: unknown) => typeof v === 'object' && v !== null && 'en' in v && 'zh' in v;
			expect(both(r.value.chat!.greeting) && both(r.value.chat!.placeholder)).toBe(true);
			expect(r.value.chat!.suggestions.every((s) => both(s.text) && both(s.prompt))).toBe(true);
			// Nothing to sign in to before the first try: an example is there to be tried.
			expect(r.value.account).toBeUndefined();
			expect(r.value.agent.instructions!.length).toBeLessThanOrEqual(3000);
			expect(r.value.brand.logo).toBe('./logo.svg');
		});
	}
});

describe('contentSecurityPolicy', () => {
	test('app: only what the config names; <style> elements only, never style attributes, inline scripts or eval', () => {
		const app = valid({
			...minimal,
			agent: { relay: 'wss://relay.example.com' },
			allowedOrigins: ['https://cdn.example.com'],
			capabilities: { save: { url: 'https://api.example.com/save' }, local: { url: '/api/x' } },
			account: { provider: 'sub3', product: 'acme/app' },
		});
		expect(contentSecurityPolicy('app', app)).toBe(
			"default-src 'none'; script-src 'self'; style-src 'self'; style-src-elem 'self' 'unsafe-inline'; style-src-attr 'none'; font-src 'self'; img-src 'self' data: https://cdn.example.com; media-src 'self' blob: https://cdn.example.com; connect-src 'self' https://relay.example.com wss://relay.example.com https://sub3.dev https://api.example.com; frame-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'",
		);
		// Every relay the app allows, and no other.
		const two = contentSecurityPolicy('app', valid({ ...minimal, agent: { relay: 'wss://r1.example.com', relays: ['wss://r2.example.com'] } }));
		expect(two).toContain("connect-src 'self' https://r1.example.com wss://r1.example.com https://r2.example.com wss://r2.example.com;");
		const open = contentSecurityPolicy('app', valid(minimal));
		expect(open).toContain("connect-src 'self' https://relay.webacp.dev wss://relay.webacp.dev;");
		expect(open).toContain("img-src 'self' data: https:;");
		expect(open).not.toContain('unsafe-eval');
		// A sub3 site with a path (sandbox, self-hosted): connect-src names its origin.
		const sandbox = contentSecurityPolicy('app', valid({ ...minimal, account: { provider: 'sub3', product: 'acme/app', site: 'https://id.example.com/sandbox/' } }));
		expect(sandbox).toContain(' https://id.example.com;');
	});

	test('site and widget', () => {
		expect(contentSecurityPolicy('site')).toBe("default-src 'none'; style-src 'self'; img-src 'self' data:; script-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'");
		expect(contentSecurityPolicy('widget')).toContain("connect-src 'none'");
	});

	test('_headers: no other site may frame the app or widget.html (a <meta> cannot say frame-ancestors)', () => {
		const text = hostHeaders();
		for (const path of ['/app/*', '/widget.html', '/widget']) {
			expect(text).toContain(`\n${path}\n  Content-Security-Policy: frame-ancestors 'self'\n`);
		}
	});

	test('_headers: the app’s chunks (named by their content) are kept a year', () => {
		expect(hostHeaders()).toContain('\n/app/assets/*\n  Cache-Control: public, max-age=31536000, immutable');
	});

	test('withCsp puts the meta right after the charset and refuses a page with its own', () => {
		const html = withCsp('<html><head><meta charset="utf-8" /><title>x</title></head></html>', "default-src 'none'");
		expect(html).toBe('<html><head><meta charset="utf-8" />\n\t\t<meta http-equiv="Content-Security-Policy" content="default-src \'none\'" /><title>x</title></head></html>');
		expect(() => withCsp(html, 'x')).toThrow('its own Content-Security-Policy');
		expect(() => withCsp('<p>no head</p>', 'x')).toThrow('no <head>');
	});
});

describe('agent.sub3 (the sub3 a relay trusts for WebACP accounts)', () => {
	const sub3 = (v: unknown) => validateConfig({ id: 'demo', brand: { name: 'Demo' }, agent: { sub3: v } });
	test('production by default; sandbox, off, a URL', () => {
		expect((sub3('production') as any).value.agent.sub3).toBe('https://sub3.dev');
		expect((sub3('sandbox') as any).value.agent.sub3).toBe('https://sub3.dev/sandbox');
		expect((sub3('off') as any).value.agent.sub3).toBe(null);
		expect((sub3('https://sub3.example.com/') as any).value.agent.sub3).toBe('https://sub3.example.com');
		expect((sub3('http://localhost:5317') as any).value.agent.sub3).toBe('http://localhost:5317');
		expect(sub3('http://example.com').ok).toBe(false);
		expect(sub3(3).ok).toBe(false);
	});
});

describe('sub3Sites: where people sign in, where the product is', () => {
	const app = (agent: Record<string, unknown>, account: Record<string, unknown>) => valid({ ...minimal, agent, account: { provider: 'sub3', product: 'acme/app', ...account } });
	test('the examples (sandbox product, agent.sub3 by default): sign in at production, product in the sandbox', () => {
		expect(sub3Sites(app({}, { sandbox: true }))).toEqual({ product: 'https://sub3.dev/sandbox', signIn: 'https://sub3.dev', accounts: true });
	});
	test('one environment: production with production, sandbox with "sandbox"', () => {
		expect(sub3Sites(app({}, {}))).toEqual({ product: 'https://sub3.dev', signIn: 'https://sub3.dev', accounts: true });
		expect(sub3Sites(app({ sub3: 'sandbox' }, { sandbox: true }))).toEqual({ product: 'https://sub3.dev/sandbox', signIn: 'https://sub3.dev/sandbox', accounts: true });
	});
	test('"off": no account connection; the sign-in stays with the product', () => {
		expect(sub3Sites(app({ sub3: 'off' }, { sandbox: true }))).toEqual({ product: 'https://sub3.dev/sandbox', signIn: 'https://sub3.dev/sandbox', accounts: false });
	});
	test('a self-hosted sub3 for the relay, and `account.site` for the product', () => {
		expect(sub3Sites(app({ sub3: 'https://id.example.com/sub3/' }, { site: 'https://pay.example.com' }))).toEqual({ product: 'https://pay.example.com', signIn: 'https://id.example.com/sub3', accounts: true });
		expect(sub3Sites(valid(minimal))).toBeNull();
	});
	test('connect-src names both origins when they differ, once when they are the same host', () => {
		const csp = (a: AppConfig) => /connect-src ([^;]*)/.exec(contentSecurityPolicy('app', a))![1]!.split(' ');
		expect(csp(app({}, { sandbox: true })).filter((o) => o.includes('sub3'))).toEqual(['https://sub3.dev']);
		expect(csp(app({ sub3: 'https://id.example.com/sub3' }, { site: 'https://pay.example.com' }))).toEqual(expect.arrayContaining(['https://id.example.com', 'https://pay.example.com']));
		expect(csp(app({ sub3: 'off' }, { site: 'https://pay.example.com' }))).not.toContain('https://sub3.dev');
	});
	test('warnings are about going live, unchanged', () => {
		expect(configWarnings(app({}, { sandbox: true }))).toEqual(['account uses the sub3 sandbox (test USDC on Arc Testnet): set "sandbox": false before going live']);
	});
});
