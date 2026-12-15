// The app's package (src/app/package.ts): the manifest the build writes, the install on the person's
// computer through WebACP (src/chat/package.ts), and what the agent is told about it.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appPackage, build, fileFetch, packageManifest } from '../scripts/build.ts';
import { loadApp, validateConfig } from '../src/app/config.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { type PackageSource, installPackage } from '../src/chat/package.ts';
import { MANIFEST, type PackageManifest, aboutOf, manifestText, packageIndex, packagePath, readManifest, sha256Hex } from '../src/app/package.ts';
import { setup, until } from './chat-kit.ts';

let cleanups: (() => void)[] = [];
afterEach(() => {
	for (const c of cleanups) c();
	cleanups = [];
});

function folder(files: Record<string, string | Uint8Array>): string {
	const dir = mkdtempSync(join(tmpdir(), 'genui-package-'));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
	return dir;
}

/** A package in memory: its manifest (as the build would write it) and its files. */
async function source(files: Record<string, string>, tamper: Record<string, string> = {}): Promise<PackageSource & { manifestValue: PackageManifest; fetched: string[] }> {
	const manifestValue: PackageManifest = { version: 1, files: [] };
	for (const [path, text] of Object.entries(files)) manifestValue.files.push({ path, bytes: new TextEncoder().encode(text).length, sha256: await sha256Hex(text), about: aboutOf(text) });
	const fetched: string[] = [];
	return {
		manifestValue,
		fetched,
		manifest: async () => JSON.parse(manifestText(manifestValue)),
		file: async (path) => {
			fetched.push(path);
			return tamper[path] ?? files[path]!;
		},
	};
}

/** A computer's app folder, as WebACP 0.8+ answers the three methods the install uses. */
function computer(o: { version?: string; workspace?: string | null; refuse?: (path: string) => boolean } = {}) {
	const home = '/home/u/webacp-apps/app.test';
	const disk = new Map<string, string>();
	const calls: { method: string; path?: string }[] = [];
	const info = { version: o.version ?? '0.9.0', ...(o.workspace === undefined ? { workspace: home } : o.workspace === null ? { workspace: null } : { workspace: o.workspace }) };
	const request = async (method: string, params?: any) => {
		calls.push({ method, path: params?.path });
		if (method === '_webacp/workspace') return { path: home, created: true };
		if (method === '_webacp/file/read') {
			const text = disk.get(String(params.path).slice(home.length + 1));
			if (text === undefined) throw { code: -32602, message: 'no such file' };
			return { path: params.path, text };
		}
		if (method === '_webacp/workspace/write') {
			if (o.refuse?.(params.path)) throw { code: -32602, message: 'refused' };
			disk.set(params.path, params.content);
			return { path: params.path, bytes: params.content.length };
		}
		throw { code: -32601, message: method };
	};
	return { home, disk, calls, info, request, writes: () => calls.filter((c) => c.method === '_webacp/workspace/write').map((c) => c.path) };
}

describe('paths, manifests and the index', () => {
	test('a path is what a computer keeps inside an app folder', () => {
		for (const ok of ['a.md', 'drills/names and faces.md', '记忆/宫殿.md', 'scripts/score.py', 'a/b/c/d.txt']) expect(packagePath(ok)).toBe(true);
		for (const bad of ['', '/a.md', 'a//b.md', '../a.md', 'a/../b.md', '.hidden', 'a/.git/config', 'a.', 'a /b.md', 'a\\b.md', 'c:a.md', 'a?.md', 'a\nb.md', MANIFEST, 'manifest.json', 'x'.repeat(241), 7, null]) expect(packagePath(bad)).toBe(false);
		expect(packagePath(`sub/${MANIFEST}`)).toBe(true); // only the top-level name is taken
	});

	test('a manifest is read strictly: version, paths, sizes, hashes, one name once', () => {
		const file = { path: 'a.md', bytes: 3, sha256: 'a'.repeat(64) };
		expect(readManifest({ version: 1, files: [file] })).toEqual({ version: 1, files: [file] });
		expect(readManifest({ version: 1, files: [{ ...file, about: 'What it is' }] })!.files[0]!.about).toBe('What it is');
		for (const bad of [
			null,
			[],
			{ version: 2, files: [file] },
			{ version: 1, files: {} },
			{ version: 1, files: [{ ...file, path: '../a.md' }] },
			{ version: 1, files: [{ ...file, bytes: 200_001 }] },
			{ version: 1, files: [{ ...file, bytes: 1.5 }] },
			{ version: 1, files: [{ ...file, sha256: 'A'.repeat(64) }] },
			{ version: 1, files: [{ ...file, about: 'two\nlines' }] },
			{ version: 1, files: [file, { ...file, path: 'A.md' }] },
			{ version: 1, files: Array.from({ length: 64 }, (_, i) => ({ ...file, path: `${i}.md` })) },
		])
			expect(readManifest(bad)).toBeNull();
		// Unknown keys are dropped; the text is the same wherever it is written.
		expect(manifestText(readManifest({ version: 1, files: [{ ...file, extra: 1 }], more: true })!)).toBe(manifestText({ version: 1, files: [file] }));
	});

	test('a file is described by its front matter, else by its first heading', () => {
		expect(aboutOf('---\ntitle: T\ndescription: "The sound table"\n---\n# Major')).toBe('The sound table');
		expect(aboutOf('---\ntitle: T\n---\n\n## The palace\ntext')).toBe('The palace');
		expect(aboutOf('Intro line\n\n# A  heading   here\n')).toBe('A heading here');
		expect(aboutOf('print("no heading")')).toBeUndefined();
		expect(Array.from(aboutOf(`# ${'长'.repeat(400)}`)!).length).toBe(160);
	});

	test('the index names every file where the agent finds it', () => {
		const m: PackageManifest = { version: 1, files: [{ path: 'drills/names.md', bytes: 1, sha256: 'a'.repeat(64), about: 'Names' }, { path: 'score.py', bytes: 1, sha256: 'b'.repeat(64) }] };
		expect(packageIndex(m)).toMatch(/^THE APP'S PACKAGE \(.*installed on this computer in package\/\)\. Read a file when its subject comes up[^\n]*\n- package\/drills\/names\.md: Names\n- package\/score\.py$/);
		expect(packageIndex(m, '/home/u/webacp-apps/x/package')).toContain('\n- /home/u/webacp-apps/x/package/drills/names.md: Names\n');
		expect(packageIndex(m, 'C:\\Users\\u\\webacp-apps\\x\\package')).toContain('\n- C:\\Users\\u\\webacp-apps\\x\\package\\drills\\names.md: Names\n');
		expect(packageIndex({ version: 1, files: [] })).toBe('');
	});
});

describe('the build writes the manifest', () => {
	test('every file under the folder, as text, sorted; hidden files are left out; a byte-order mark does not count', async () => {
		const dir = folder({ 'package/b.md': '# B\n', 'package/a/one.md': '---\ndescription: One\n---\nx', 'package/tool.py': 'print(1)\n', 'package/.DS_Store': 'x', 'package/bom.md': '\ufeff# Marked\n' });
		const m = await packageManifest(dir, 'package');
		expect(m.files.map((f) => [f.path, f.about])).toEqual([['a/one.md', 'One'], ['b.md', 'B'], ['bom.md', 'Marked'], ['tool.py', undefined]]);
		expect(m.files[1]).toEqual({ path: 'b.md', bytes: 4, sha256: await sha256Hex('# B\n'), about: 'B' });
		// What a page reads with Response.text() (no mark) is what was hashed.
		expect(m.files[2]!.sha256).toBe(await sha256Hex('# Marked\n'));
		expect(readManifest(JSON.parse(manifestText(m)))).toEqual(m);
	});

	test('what a computer would not keep is refused, every problem named', async () => {
		const dir = folder({ 'package/ok.md': 'x', 'package/big.md': 'x'.repeat(200_001), 'package/bin.dat': new Uint8Array([0xff, 0xfe, 0x00]), 'package/nul.txt': 'a\0b', 'package/MANIFEST.json': '{}', 'package/q?.md': 'x', 'target.md': 'x' });
		symlinkSync(join(dir, 'target.md'), join(dir, 'package', 'link.md'));
		const error = await packageManifest(dir, 'package').catch((e: Error) => e.message);
		for (const part of ['big.md: 200001 bytes', 'bin.dat: not UTF-8 text', 'nul.txt: not text', 'MANIFEST.json: the build writes this file', 'q?.md: not a name every computer keeps', 'link.md: a link']) expect(error).toContain(part);
		expect(await packageManifest(folder({ 'package/.keep': '' }), 'package').catch((e: Error) => e.message)).toContain('no files');
		expect(await packageManifest(folder({ 'x.md': '' }), 'package').catch((e: Error) => e.message)).toContain('package/ is not a folder of the app directory');
		const many = Object.fromEntries(Array.from({ length: 64 }, (_, i) => [`package/${i}.md`, 'x']));
		expect(await packageManifest(folder(many), 'package').catch((e: Error) => e.message)).toContain('64 files, more than 63');
	});

	test('agent.package in app.json: a folder name; the instructions with the index must fit the rules', async () => {
		const base = { id: 'x', brand: { name: 'X' } };
		const read = (pkg: unknown) => validateConfig({ ...base, agent: { package: pkg } });
		for (const ok of ['./package', 'package', 'package/', 'skills_v2']) expect((read(ok) as any).value.agent.package).toBe(ok.replace(/^\.\//, '').replace(/\/$/, ''));
		for (const bad of ['', '../x', 'a/b', '/abs', 'docs', 'og', 'hero-big', '.hidden', 7]) expect(read(bad).ok).toBe(false);
		expect((validateConfig(base) as any).value.agent.package).toBeUndefined();

		const dir = folder({ 'app.json': JSON.stringify({ ...base, agent: { instructions: './instructions.md', package: './package' } }), 'instructions.md': 'x'.repeat(8000), 'package/a.md': `# ${'y'.repeat(200)}` });
		const app = await loadApp(pathToFileURL(`${dir}/`), fileFetch);
		if (!app.ok) throw new Error(app.errors.join());
		expect((await appPackage(dir, app.value))!.files).toHaveLength(1);
		for (let i = 0; i < 60; i++) writeFileSync(join(dir, 'package', `${String(i).padStart(2, '0')}-${'n'.repeat(60)}.md`), `# ${'z'.repeat(150)}`);
		expect(await appPackage(dir, app.value).catch((e: Error) => e.message)).toMatch(/the instructions with the package's index are \d+ characters, more than the 16000/);
	});

	test('the memory example builds with its package: the files and the manifest under app/package/', async () => {
		const out = mkdtempSync(join(tmpdir(), 'genui-package-out-'));
		cleanups.push(() => rmSync(out, { recursive: true, force: true }));
		await build(join(import.meta.dir, '..', 'examples', 'memory'), out);
		const m = readManifest(await Bun.file(join(out, 'app', 'package', MANIFEST)).json())!;
		expect(m.files.map((f) => f.path)).toEqual(['drills/names-and-faces.md', 'major-system.md', 'palace.md']);
		for (const f of m.files) expect(await sha256Hex(await Bun.file(join(out, 'app', 'package', f.path)).text())).toBe(f.sha256);
		// The same build: the service worker for push, the web app manifest, its link and its place in the policy.
		expect(await Bun.file(join(out, 'app', 'sw.js')).text()).toContain('notificationclick');
		expect(await Bun.file(join(out, 'app', 'manifest.webmanifest')).json()).toMatchObject({ name: 'Memory Gym', start_url: '/app/', scope: '/app/', display: 'standalone', icons: [{ src: '/app/logo.svg', type: 'image/svg+xml' }] });
		const html = await Bun.file(join(out, 'app', 'index.html')).text();
		expect(html).toContain('<link rel="manifest" href="/app/manifest.webmanifest">');
		expect(html).toContain("manifest-src 'self'");
		// The headers a static host sends: frame-ancestors for the app and the widget host.
		expect(await Bun.file(join(out, '_headers')).text()).toContain("/widget.html\n  Content-Security-Policy: frame-ancestors 'self'");
	}, 120_000);
});

describe('installing on the computer', () => {
	test('a first install writes every file, then the manifest; a second look writes nothing', async () => {
		const pc = computer();
		const src = await source({ 'a.md': '# A', 'drills/b.md': '# B' });
		const installed = await installPackage(pc.request, pc.info, src);
		expect(installed).toEqual({ manifest: src.manifestValue, folder: `${pc.home}/package`, current: true });
		expect(pc.calls.map((c) => [c.method, c.path])).toEqual([
			['_webacp/file/read', `${pc.home}/package/MANIFEST.json`],
			['_webacp/workspace/write', 'package/a.md'],
			['_webacp/workspace/write', 'package/drills/b.md'],
			['_webacp/workspace/write', 'package/MANIFEST.json'],
		]);
		expect(pc.disk.get('package/drills/b.md')).toBe('# B');
		expect(pc.disk.get('package/MANIFEST.json')).toBe(manifestText(src.manifestValue));

		pc.calls.length = 0;
		src.fetched.length = 0;
		expect((await installPackage(pc.request, pc.info, src))!.current).toBe(true);
		expect(pc.writes()).toEqual([]);
		expect(src.fetched).toEqual([]);
	});

	test('an update writes only what changed; a file the new package dropped leaves the manifest', async () => {
		const pc = computer();
		await installPackage(pc.request, pc.info, await source({ 'a.md': '# A', 'b.md': '# B', 'old.md': '# Old' }));
		pc.calls.length = 0;
		const next = await source({ 'a.md': '# A', 'b.md': '# B, better', 'c.md': '# C' });
		const installed = await installPackage(pc.request, pc.info, next);
		expect(pc.writes()).toEqual(['package/b.md', 'package/c.md', 'package/MANIFEST.json']);
		expect(next.fetched).toEqual(['b.md', 'c.md']);
		expect(installed!.manifest.files.map((f) => f.path)).toEqual(['a.md', 'b.md', 'c.md']);
		expect(pc.disk.get('package/b.md')).toBe('# B, better');
		expect(pc.disk.has('package/old.md')).toBe(true); // WebACP has no delete for apps: it stays, unlisted
		expect(packageIndex(installed!.manifest)).not.toContain('old.md');
	});

	test('a file that does not match the manifest stops the update: the older package stays declared', async () => {
		const pc = computer();
		const first = await source({ 'a.md': '# A', 'b.md': '# B' });
		await installPackage(pc.request, pc.info, first);
		const torn = await source({ 'a.md': '# A2', 'b.md': '# B2' }, { 'b.md': '# from another deploy' });
		const installed = await installPackage(pc.request, pc.info, torn);
		expect(installed).toEqual({ manifest: first.manifestValue, folder: `${pc.home}/package`, current: false });
		expect(pc.disk.get('package/MANIFEST.json')).toBe(manifestText(first.manifestValue));
		expect(pc.disk.get('package/b.md')).toBe('# B');
		// The next page load, with the site whole again, finishes it.
		const whole = await source({ 'a.md': '# A2', 'b.md': '# B2' });
		expect((await installPackage(pc.request, pc.info, whole))!.current).toBe(true);
		expect(pc.disk.get('package/b.md')).toBe('# B2');
	});

	test('nothing on a fresh computer when a file is torn or a write is refused', async () => {
		const torn = computer();
		expect(await installPackage(torn.request, torn.info, await source({ 'a.md': '# A' }, { 'a.md': 'other' }))).toBeNull();
		expect(torn.disk.size).toBe(0);
		const refusing = computer({ refuse: (path) => path.endsWith('b.md') });
		expect(await installPackage(refusing.request, refusing.info, await source({ 'a.md': '# A', 'b.md': '# B' }))).toBeNull();
		expect(refusing.disk.has('package/MANIFEST.json')).toBe(false);
	});

	test('no app folder yet: the device makes it; before 0.8, without app folders or without a manifest: nothing is asked', async () => {
		const fresh = computer({ workspace: null });
		const src = await source({ 'a.md': '# A' });
		expect((await installPackage(fresh.request, fresh.info, src))!.folder).toBe(`${fresh.home}/package`);
		expect(fresh.calls[0]!.method).toBe('_webacp/workspace');

		for (const pc of [computer({ version: '0.7.2' }), computer()]) {
			const info = pc.info.version === '0.7.2' ? pc.info : { version: '0.9.0' }; // no `workspace` key: a device without app folders
			expect(await installPackage(pc.request, info, src)).toBeNull();
			expect(pc.calls).toEqual([]);
		}
		const pc = computer();
		expect(await installPackage(pc.request, pc.info, { manifest: async () => ({ version: 9 }), file: async () => '' })).toBeNull();
		expect(await installPackage(pc.request, pc.info, { manifest: () => Promise.reject(new Error('404')), file: async () => '' })).toBeNull();
		expect(pc.calls).toEqual([]);
	});

	test('a Windows folder: the manifest is read by a path with its separators', async () => {
		const calls: any[] = [];
		const request = async (method: string, params?: any) => {
			calls.push([method, params?.path]);
			if (method === '_webacp/file/read') throw { code: -32602 };
			return {};
		};
		const installed = await installPackage(request, { version: '0.9.0', workspace: 'C:\\Users\\u\\webacp-apps\\app' }, await source({ 'drills/a.md': '# A' }));
		expect(calls[0]).toEqual(['_webacp/file/read', 'C:\\Users\\u\\webacp-apps\\app\\package\\MANIFEST.json']);
		expect(calls[1]).toEqual(['_webacp/workspace/write', 'package/drills/a.md']); // WebACP's own paths use `/`
		expect(installed!.folder).toBe('C:\\Users\\u\\webacp-apps\\app\\package');
	});
});

describe('in a conversation (fake relay and device)', () => {
	const all = (prompt: any[]) => prompt.map((b) => String(b.text ?? '')).join('\n');
	async function ready(o: Parameters<typeof setup>[0] = {}) {
		const t = await setup(o);
		cleanups.push(() => t.hub.stop());
		await t.hub.start();
		const c = t.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready', 'prepared');
		return { ...t, c };
	}

	test('installed before the first session; the rules the device keeps end with the index; the agent is told once, by the device', async () => {
		const src = await source({ 'method.md': '# The method', 'drills/one.md': '# Drill one' });
		const { c, state, world } = await ready({ page: { package: src } });
		await c.send('one');
		expect(state.written.map((w) => w.path)).toEqual(['package/method.md', 'package/drills/one.md', 'package/MANIFEST.json']);
		expect(state.setups).toHaveLength(1);
		expect(state.setups[0].rules).toBe(`DOMAIN RULES\n\n${packageIndex(src.manifestValue)}`);
		const conn = world.conns.find((x) => x.sent('session/new').length)!;
		const order = conn.received.map((m) => m.method).filter((m) => ['_webacp/workspace/write', '_webacp/workspace/setup', '_webacp/tools/register', 'session/new'].includes(m));
		expect(order).toEqual(['_webacp/workspace/write', '_webacp/workspace/write', '_webacp/workspace/write', '_webacp/workspace/setup', '_webacp/tools/register', 'session/new']);
		expect(c.domainOnDevice).toBe(true);
		expect(all(state.seen[0]!.prompt).split('- package/method.md: The method').length - 1).toBe(1);
		expect(all(state.prompts[0]!.prompt)).not.toContain('package/method.md');
		expect(state.registered.at(-1).instructions).not.toContain('package/method.md');
	});

	test('a session in another folder: the page gives the instructions and the index itself, by absolute path', async () => {
		const src = await source({ 'method.md': '# The method' });
		const { c, state } = await ready({ page: { package: src } });
		await c.useFolder('/home/u/projects');
		await until(() => c.phase.peek() === 'ready' && c.cwd.peek() === '/home/u/projects');
		await c.send('hi');
		expect(c.domainOnDevice).toBe(false);
		const line = '- /home/u/webacp-apps/genui.test/package/method.md: The method';
		expect(state.prompts.at(-1)!.prompt.at(-1).text).toContain(`\n\nDOMAIN RULES\n\nTHE APP'S PACKAGE`);
		expect(state.prompts.at(-1)!.prompt.at(-1).text).toContain(`${line}\n</genui-guide>`);
		expect(state.registered.at(-1).instructions).toContain(line);
		expect(state.written.filter((w) => w.path === 'package/MANIFEST.json')).toHaveLength(1); // installed once this page load
	});

	test('a 0.7 device: no install, no index; the instructions go as before', async () => {
		const src = await source({ 'method.md': '# The method' });
		const { c, state } = await ready({ version: '0.7.0', page: { package: src } });
		await c.send('one');
		expect(state.written).toEqual([]);
		expect(src.fetched).toEqual([]);
		expect(state.setups.map((s) => s.rules)).toEqual(['DOMAIN RULES']);
	});

	test('an app without a package: nothing changes (no read, no write)', async () => {
		const { c, state } = await ready();
		await c.send('one');
		expect(state.written).toEqual([]);
		expect(state.fileReads).toEqual([]);
		expect(state.setups).toEqual([{ rules: 'DOMAIN RULES' }]);
	});
});
