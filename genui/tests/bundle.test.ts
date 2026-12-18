// The app's first load (build.ts buildApp, the same bundle for every app): the entry script
// stays under its gzip budget, and what was split out of it stays out — each lazy module is
// checked by name in the build's metafile, so an import that pulls one back fails here.
// Also: the chunks the first screen needs are preloaded beside the entry (and Chinese, by the
// boot script, for a page that was in Chinese), and the English strings only lazily loaded
// views read stay out of the entry (src/i18n/i18n-more.ts).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { type Metafile, PRELOAD, PRELOAD_ZH, buildApp, chunkUrls, configPreloads } from '../scripts/build.ts';

/** The entry script's budget (gzip): 250 KB, set by the owner (2026-12-11). Do not lower it or
 * "restore" an older value: the entry was ~150 KB when this was set, the rest is headroom. What
 * keeps the entry small is the LAZY list below, not this number. */
const ENTRY_BUDGET = 250 * 1024;

/** Modules that must not be in the entry, and why each is a chunk. */
const LAZY: Record<string, string> = {
	'node_modules/markdown-it/dist/markdown-it.mjs': 'markdown-it: preloaded beside the entry',
	'node_modules/linkify-it/build/index.mjs': "markdown-it's linkify",
	'src/i18n/i18n-zh.ts': 'Chinese strings: preloaded by the boot script for a Chinese page',
	'src/chat/strings-zh.ts': "the engine's Chinese strings",
	'src/i18n/i18n-more.ts': 'English strings only lazy views read',
	'../clients/ts/connection.ts': 'the WebACP connection (the shared browser client): preloaded beside the entry',
	'../clients/ts/e2e.ts': "the connection's end-to-end encryption",
	'src/chat/record-read.ts': 'reading whole records (opens without a kept copy, catch-up)',
	'src/chat/device-result.ts': "a device card's answer",
	'src/chat/file-open.ts': 'opening a file the agent named, and reading a big one in parts',
	'src/chat/instructions.ts': "the agent's instructions (loaded with the tools' registration)",
	'src/chat/voice.ts': 'the speaker and the microphone (voice chunk)',
	'src/chat/voices.ts': 'voice ranking (voice chunk)',
	'src/chat/align.ts': 'word timings fitted to audio (voice chunk)',
	'src/chat/speech-text.ts': 'sentences and words to read (voice chunk)',
	'src/chat/read-along.ts': 'read-along (voice chunk)',
	'src/chat-ui/read-along.ts': 'the read-along player and highlights',
	'src/chat-ui/composer-voice.ts': "the composer's recording row and voice bar",
	'src/chat-ui/settings.ts': 'settings',
	'src/chat-ui/inspect.ts': 'the context inspector (opened from settings)',
	'src/chat-ui/seams.ts': "the context's seams in the thread (read after a turn)",
	'../clients/ts/context.ts': "the context inspector's shared part",
	'src/chat-ui/voice-settings.ts': 'voice settings',
	'src/chat-ui/folders.ts': 'the folder picker and share tree',
	'src/chat-ui/options.ts': "the conversation's options panel",
	'src/chat-ui/viewer.ts': 'the image viewer and the confirm dialog',
	'src/chat-ui/pairing.ts': 'pairing and "your computers"',
	'src/chat-ui/programs.ts': 'keys for programs (settings, its dialog)',
	'src/chat/program-keys.ts': "keys for programs: the engine's part",
	'src/program-secret.ts': "a program key's secret string",
	'src/chat-ui/lumen.ts': 'the "show as a code" dialog',
	'src/chat-ui/install.ts': 'the install / update card',
	'src/chat-ui/goals.ts': 'goals and proposals',
	'src/chat-ui/items/device.ts': 'device cards (a device tool asks the person)',
	'src/chat-ui/items/permission.ts': 'permission cards',
	'src/chat-ui/items/cards.ts': 'opened files and update cards',
	'src/chat-ui/items/voice.ts': "a voice message's row",
	'src/chat-ui/items/diff.ts': 'a tool row\'s diff (when opened)',
	'src/account/account-plans.ts': 'the plans (paywall)',
	'src/icons/icons-catalogue.ts': 'icons only documents use',
	'src/rich/mermaid.ts': 'the Mermaid wrapper',
	'src/scan/dialog.ts': 'the scanner',
	'node_modules/viem/_esm/index.js': 'viem (widgets only)',
};

let dir = '';
let meta: Metafile;
let html = '';
let entry = '';

beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'genui-bundle-'));
	meta = await buildApp(dir);
	html = readFileSync(join(dir, 'index.html'), 'utf8');
	entry = Object.keys(meta.outputs).find((k) => meta.outputs[k]!.entryPoint === 'index.html' && k.endsWith('.js'))!;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const inEntry = () => new Set(Object.keys(meta.outputs[entry]!.inputs));

describe('the first load', () => {
	test('the entry script is within its gzip budget', () => {
		const bytes = readFileSync(join(dir, entry));
		const gz = gzipSync(bytes).length;
		console.log(`entry ${(bytes.length / 1024).toFixed(1)} KB, ${(gz / 1024).toFixed(1)} KB gzip (budget ${ENTRY_BUDGET / 1024} KB)`);
		expect(gz).toBeLessThanOrEqual(ENTRY_BUDGET);
	});

	for (const [module, why] of Object.entries(LAZY)) {
		test(`not in the entry: ${module} (${why})`, () => {
			// Built (a renamed module must not make this pass by itself); viem only in the vendor bundles.
			if (!module.startsWith('node_modules/viem/')) expect(meta.inputs[module] ? 'built' : 'missing from the build').toBe('built');
			expect(inEntry().has(module)).toBe(false);
		});
	}

	test('no test code, no guide text in the entry', () => {
		const bad = [...inEntry()].filter((m) => m.startsWith('tests/') || /guide\.ts$/.test(m));
		expect(bad).toEqual([]);
	});

	test('markdown-it, the connection and the instructions are preloaded beside the entry; Chinese only through the boot script', () => {
		const preloads = [...html.matchAll(/<link rel="modulepreload" crossorigin href="([^"]+)">/g)].map((m) => m[1]);
		const wanted = PRELOAD.flatMap((source) => chunkUrls(meta, source));
		expect(preloads).toEqual(wanted);
		expect(preloads.some((u) => /\/markdown-it-[\w]+\.js$/.test(u!))).toBe(true);
		expect(preloads.some((u) => /\/connection-[\w]+\.js$/.test(u!))).toBe(true);
		expect(preloads.some((u) => /\/instructions-[\w]+\.js$/.test(u!))).toBe(true);
		// Requested together with the entry: right after it, before the boot script.
		expect(html.indexOf('rel="modulepreload"')).toBeGreaterThan(html.indexOf('type="module"'));
		expect(html.indexOf('rel="modulepreload"')).toBeLessThan(html.indexOf('/app/boot.js'));
		const boot = readFileSync(join(dir, 'boot.js'), 'utf8');
		for (const url of PRELOAD_ZH.flatMap((source) => chunkUrls(meta, source))) {
			expect(boot).toContain(url);
			expect(html).not.toContain(url);
		}
	});

	test('the config and its instructions file: preloaded under URLs carrying their content hash (a change is a new URL)', async () => {
		const app = mkdtempSync(join(tmpdir(), 'genui-config-preload-'));
		try {
			writeFileSync(join(app, 'app.json'), JSON.stringify({ agent: { instructions: './instructions.md' } }));
			writeFileSync(join(app, 'instructions.md'), 'Be brief.');
			const first = await configPreloads(app);
			expect(first.links).toMatch(/^<link rel="preload" href="\/app\/app\.json\?v=[0-9a-f]{12}" as="fetch" crossorigin><link rel="preload" href="\/app\/instructions\.md\?v=[0-9a-f]{12}" as="fetch" crossorigin>$/);
			expect(first.attributes).toMatch(/^ data-app="\/app\/app\.json\?v=[0-9a-f]{12}" data-instructions="\/app\/instructions\.md\?v=[0-9a-f]{12}"$/);
			writeFileSync(join(app, 'instructions.md'), 'Be briefer.');
			const second = await configPreloads(app);
			expect(second.attributes.split('data-instructions')[0]).toBe(first.attributes.split('data-instructions')[0]);
			expect(second.attributes).not.toBe(first.attributes);
			// Instructions written in app.json itself: only the config.
			writeFileSync(join(app, 'app.json'), JSON.stringify({ agent: { instructions: 'Be brief.' } }));
			expect((await configPreloads(app)).links).not.toContain('instructions');
		} finally {
			rmSync(app, { recursive: true, force: true });
		}
	});

	test('a preload names a chunk the build no longer splits: the build fails (it never silently stops matching)', () => {
		expect(() => chunkUrls(meta, 'src/nothing-like-this.ts')).toThrow('no chunk for src/nothing-like-this.ts');
	});

	test('English strings: entry code reads only src/i18n/i18n.ts; a module reading one of src/i18n/i18n-more.ts imports it', () => {
		const root = join(import.meta.dir, '..');
		const read = (f: string) => readFileSync(join(root, f), 'utf8');
		const keysOf = (file: string, start: string) => {
			const src = read(file);
			const at = src.indexOf(start);
			return [...src.slice(at, src.indexOf('\n};', at)).matchAll(/^\t(\w+): /gm)].map((m) => m[1]!);
		};
		const more = keysOf('src/i18n/i18n-more.ts', 'const more = {');
		expect(more.length).toBeGreaterThan(100);
		const skip = new Set(['src/i18n/i18n.ts', 'src/i18n/i18n-more.ts', 'src/i18n/i18n-zh.ts']);
		const files = Object.keys(meta.inputs).filter((f) => f.startsWith('src/') && f.endsWith('.ts') && !skip.has(f));
		const entryFiles = new Set([...inEntry()].filter((f) => files.includes(f)));
		const wrong: string[] = [];
		for (const f of files) {
			const src = read(f);
			if (entryFiles.has(f)) {
				// Any `.key` in entry code (also in prose): it must be an entry string.
				for (const k of more) if (new RegExp(`\\.${k}\\b`).test(src)) wrong.push(`${f} (in the entry) reads ${k}`);
			} else if (more.some((k) => new RegExp(`\\bs\\.${k}\\b`).test(src)) && !/^import '(?:\.\.?\/)+(?:i18n\/)?i18n-more\.ts';$/m.test(src)) {
				wrong.push(`${f} reads strings of src/i18n/i18n-more.ts without importing it`);
			}
		}
		expect(wrong).toEqual([]);
	});
});
