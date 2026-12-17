// ad55ed6: the real component needs a layout engine for scroll bounds and smooth scrolling.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { compile, compileModule } from 'svelte/compiler';

async function demoComponents() {
	const dir = fileURLToPath(new URL('../../src/lib/demo/', import.meta.url));
	const { outputFiles } = await build({
		stdin: {
			resolveDir: dir,
			contents: compileModule(`import { mount, unmount } from 'svelte';
				import Tree from './files/ShareTree.svelte';
				import Picker from './files/FolderPicker.svelte';
				import Thread from './render/Thread.svelte';
				import Composer from './ui/Composer.svelte';
				import VoicePanel from './voice/VoicePanel.svelte';
				import VoiceBar from './voice/VoiceBar.svelte';
				import { Speech } from './chat/speech.ts';
				window.Speech = Speech;
				import Widget from './render/WidgetFrame.svelte';
				const target = document.querySelector('main');
				window.attach = (chat, picker = false) => mount(picker ? Picker : Tree, { target, props: { chat, onclose() {} } });
				window.widget = (html) => mount(Widget, { target, props: { html, title: 'Plot', onreply() {} } });
				window.call = (chat = { items: [], waitingCards: [], waitingPermissions: [], setVoiceMode() {} }) => mount(VoiceBar, { target, props: { chat } });
				window.voices = (initial) => {
					const chat = $state(initial);
					mount(VoicePanel, { target, props: { chat } });
				};
				window.showChat = (initial) => {
					const chat = $state(initial);
					window.finishReply = () => { chat.busy = false; };
					const thread = mount(Thread, { target, props: { chat, starting: false, checkNotice() {} } });
					const composer = mount(Composer, { target, props: { chat } });
					window.closeChat = () => Promise.all([unmount(thread), unmount(composer)]);
				};`, { filename: 'demo.svelte.js' }).js.code
		},
		bundle: true, write: false, conditions: ['browser'],
		outdir: 'in-memory',
		define: { 'import.meta.env': '{"VITE_PREVIEW_ORIGIN":"https://preview.test"}' },
		plugins: [{
			name: 'demo-components',
			setup(builder) {
				builder.onLoad({ filter: /\.css$/ }, ({ path, suffix }) =>
					suffix === '?raw' ? { contents: readFileSync(path, 'utf8'), loader: 'text' } : undefined);
				builder.onLoad({ filter: /(ShareTree|FolderPicker|FolderNav|Spinner|LoadingDots|Thread|Composer|AttachmentPreview|ToolRow|DeviceCard|PermissionCard|VoiceBubble|VoicePanel|VoiceBar|WidgetFrame)\.svelte$/ }, ({ path }) => ({
					contents: compile(readFileSync(path, 'utf8'), { filename: path, css: 'injected' }).js.code
				}));
				builder.onLoad({ filter: /chat\.svelte\.ts$/ }, () => ({ contents: "export { message } from './util.ts'" }));
				// Icons, Markdown rendering and unrelated cards are outside these layout checks.
				builder.onLoad({ filter: /\.svelte$/ }, () => ({ contents: 'export default function Stub() {}' }));
			}
		}]
	});
	return Object.fromEntries(outputFiles.map((file) => [file.path.split('.').at(-1), file.text]));
}

let browser, script;
after(() => browser?.close());
async function componentPage(t, html = '<main></main>') {
	try {
		browser ??= await chromium.launch({ channel: 'chrome' });
	} catch (error) {
		if (process.env.CI) throw error;
		return t.skip('no Chrome');
	}
	const page = await browser.newPage();
	t.after(() => page.close());
	page.setDefaultTimeout(4000);
	// A real origin for voice preferences and the preview host's parent check, served entirely in memory.
	await page.route('**/*', (route) => route.abort());
	await page.route('https://demo.test/', (route) => route.fulfill({ contentType: 'text/html', body: html }));
	await page.goto('https://demo.test/');
	script ??= await demoComponents();
	await page.addStyleTag({ content: script.css });
	await page.addScriptTag({ content: script.js });
	return page;
}

test('jumping places clears selection and scrolls the opened root into view after a delayed listing', async (t) => {
	const page = await componentPage(t, '<main style="display:flex;width:440px;height:480px"></main>');
	if (!page) return;
	await page.evaluate(() => {
		const folders = (path) => Array.from({ length: 60 }, (_, i) => ({ name: 'Folder ' + i, path: path + '/' + i }));
		window.attach({
			async browse(path) {
				if (!path) return { folders: [{ name: 'Home', path: '/home', kind: 'home' }, { name: 'Disk', path: '/disk' }] };
				if (path === '/disk') await new Promise((resolve) => {
					window.diskLoads = (window.diskLoads ?? 0) + 1;
					window.releaseDisk = resolve;
				});
				return { folders: folders(path) };
			}
		});
	});
	const tree = page.getByRole('tree');
	const filter = page.getByRole('textbox');
	const home = tree.locator('[data-path="/home"]');
	const disk = tree.locator('[data-path="/disk"]');
	const place = page.locator('.places').getByRole('button', { name: 'Disk', exact: true });
	await tree.locator('[data-path="/home/59"]').waitFor();
	await filter.fill('Folder 59');
	assert.deepEqual(await tree.getByRole('treeitem').evaluateAll((rows) => rows.map((r) => r.dataset.path)), ['/home', '/home/59']);
	await tree.getByRole('button', { name: 'Folder 59' }).click();
	// The places bar is hidden while filtering. Clearing the filter keeps the selection.
	await filter.fill('');
	assert.equal(await tree.getByRole('treeitem', { selected: true }).count(), 1);
	assert.ok(await tree.evaluate((el) => {
		el.scrollTop = el.scrollHeight;
		return el.scrollTop > el.clientHeight;
	}));
	await place.click();
	await page.waitForFunction(() => !!window.releaseDisk);
	await disk.getByRole('button', { name: 'Close' }).click();
	await disk.getByRole('button', { name: 'Open' }).click();
	assert.equal(await page.evaluate(() => window.diskLoads), 1);
	await page.evaluate(() => window.releaseDisk());
	await tree.locator('[data-path="/disk/59"]').waitFor();
	assert.equal(await home.getAttribute('aria-expanded'), 'false');
	assert.equal(await disk.getAttribute('aria-expanded'), 'true');
	assert.equal(await filter.inputValue(), '');
	assert.ok(await page.getByRole('button', { name: 'Share', exact: true }).isDisabled());
	// A short intermediate tree can reset scrollTop to zero. The target must
	// align with the top of the scrollport, not just happen to be visible.
	await page.waitForFunction(() => {
		const bounds = document.querySelector('[role=tree]').getBoundingClientRect();
		const row = document.querySelector('[data-path="/disk"]').getBoundingClientRect();
		return Math.abs(row.top - bounds.top) < 1 && row.bottom <= bounds.bottom;
	});
	await home.getByRole('button', { name: 'Open' }).click();
	await tree.locator('[data-path="/home/59"]').waitFor();
	assert.equal(await tree.getByRole('treeitem', { selected: true }).count(), 0, 'the old selection must not return');
});

test('the picker filters and opens folders by keyboard, then restores recents after sharing navigation', async (t) => {
	const page = await componentPage(t);
	if (!page) return;
	await page.evaluate(() => window.attach({
		cwd: '/code', info: { roots: ['/code'] }, recentFolders: ['/code/prior'], items: [], phase: 'idle',
		listFolders: async (path) => ({ path, folders: ['alpha', 'beta'].map((name) => ({ name, path: path + '/' + name })) }),
		browse: async () => ({ folders: [] }),
		useFolder: (path) => { window.chosen = path; }
	}, true));
	const filter = page.getByRole('textbox');
	await filter.fill('bet');
	assert.equal(await page.getByRole('option').count(), 1);
	await filter.press('Enter');
	await page.getByRole('button', { name: 'Work in beta' }).waitFor();
	assert.equal(await filter.inputValue(), '');
	await page.getByRole('button', { name: 'Share another…' }).click();
	await page.getByRole('button', { name: 'Back' }).click();
	await page.getByTitle('/code/prior').click();
	assert.equal(await page.evaluate(() => window.chosen), '/code/prior');
});

test('folder navigation ignores late results and refreshes a cached listing', async (t) => {
	const page = await componentPage(t);
	if (!page) return;
	await page.evaluate(() => {
		window.requests = [];
		window.attach({
			cwd: '/code', info: { roots: ['/code'] }, recentFolders: [], items: [], phase: 'idle',
			listFolders: (path) => new Promise((resolve) => requests.push((name) => resolve({ path, folders: [{ name, path: path + '/' + name }] })))
		}, true);
	});
	const filter = page.getByRole('textbox');
	const finish = (i, name) => page.evaluate(([i, name]) => requests[i](name), [i, name]);
	await finish(0, 'old');
	await page.getByRole('option', { name: 'old' }).click();
	await filter.fill('/code/b');
	await filter.press('Enter');
	await finish(2, 'right');
	await finish(1, 'late');
	assert.equal(await page.getByRole('option').innerText(), 'right');
	await page.getByTitle('/code', { exact: true }).click();
	assert.equal(await page.getByRole('option').innerText(), 'old');
	await finish(3, 'fresh');
	assert.equal(await page.getByRole('option').innerText(), 'fresh');
});

test('camera and microphone requests stay single and release late or cancelled streams', async (t) => {
	const page = await componentPage(t);
	if (!page) return;
	await page.evaluate(() => {
		window.requests = [];
		navigator.mediaDevices.getUserMedia = ({ video }) => new Promise((resolve, reject) => {
			const request = { kind: video ? 'camera' : 'mic', stops: 0, reject };
			const stream = new MediaStream();
			stream.getTracks = () => [{ stop: () => request.stops++ }];
			request.grant = () => resolve(stream);
			requests.push(request);
		});
		window.showChat({
			status: 'online', agentId: 'test', cwd: '/project', queued: [], waitingPermissions: [], configOptions: [],
			items: [1, 2, 3].map((id) => ({ id, kind: 'device', request: { action: 'camera' } })),
			finishDevice(item, outcome) { item.outcome = outcome; }
		});
	});
	const camera = page.getByRole('button', { name: 'Turn on the camera' }).first();
	const twice = (button) => button.evaluate((b) => { b.click(); b.click(); });
	const states = () => page.evaluate(() => requests.map((r) => [r.kind, r.stops]));
	await twice(camera);
	await page.getByRole('button', { name: 'Not now' }).first().click();
	await page.evaluate(() => requests[0].grant());
	assert.deepEqual(await states(), [['camera', 1]]);
	await camera.click();
	await page.evaluate(() => requests[1].reject(new Error('denied')));
	await page.getByText('Camera unavailable: denied').waitFor();
	await camera.click();
	await page.evaluate(() => requests[2].grant());
	assert.ok(await page.locator('video').evaluate((v) => v.srcObject instanceof MediaStream));
	await page.getByRole('button', { name: 'Cancel', exact: true }).click();
	assert.equal(await page.evaluate(() => requests[2].stops), 1, 'the cancelled card is still mounted');
	await twice(camera);
	await twice(page.getByRole('button', { name: 'Record a voice message' }));
	await page.evaluate(() => window.closeChat());
	await page.evaluate(() => window.call());
	await page.getByRole('button', { name: 'End the voice conversation' }).click();
	await page.evaluate(() => requests.slice(3).forEach((r) => r.grant()));
	assert.deepEqual(await states(), [['camera', 1], ['camera', 0], ['camera', 1], ['camera', 1], ['mic', 1], ['mic', 1]]);
});

test('a voice turn keeps listening through conversion and only interrupts the reply when unmuted', async (t) => {
	const page = await componentPage(t);
	if (!page) return;
	await page.evaluate(() => {
		window.events = [];
		navigator.mediaDevices.getUserMedia = async () => new MediaStream();
		window.MediaRecorder = class {
			start() { events.push('listening'); }
			stop() { this.onstop(); }
		};
		window.AudioContext = class {
			createMediaStreamSource() { return { connect() {} }; }
			createAnalyser() { return { getByteTimeDomainData: (buffer) => buffer.fill(144) }; }
			decodeAudioData() {
				return new Promise((resolve) => {
					window.finish = () => resolve(new AudioBuffer({ length: 16000, sampleRate: 16000 }));
				});
			}
			async close() {}
		};
		const chat = {
			items: [], waitingCards: [], waitingPermissions: [], speaking: false, setVoiceMode() {},
			send(_, files, recording) {
				events.push(recording.mime);
				URL.revokeObjectURL(recording.url);
				chat.speaking = true;
			},
			speaker: { stop() { events.push('interrupt'); chat.speaking = false; } }
		};
		chat.hub = { current: chat };
		chat.speech = new window.Speech(chat);
		window.call(chat);
	});
	await page.locator('.orb[data-mode="hearing"]').click();
	await page.waitForFunction(() => !!window.finish);
	// 2dd2013: the next recorder is already running while the first turn is still converting.
	assert.deepEqual(await page.evaluate(() => events), ['listening', 'listening']);
	await page.getByRole('button', { name: 'Mute', exact: true }).click();
	await page.evaluate(() => window.finish());
	await page.waitForFunction(() => events.includes('audio/wav'));
	await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
	assert.deepEqual(await page.evaluate(() => events), ['listening', 'listening', 'audio/wav']);
	await page.getByRole('button', { name: 'Unmute', exact: true }).click();
	await page.waitForFunction(() => events.includes('interrupt'));
	assert.deepEqual(await page.evaluate(() => events.slice(3)), ['listening', 'interrupt']);
	await page.getByRole('button', { name: 'End the voice conversation' }).click();
});

test('a voice transcript appears once, only the final reply piece has actions, and the composer plus is phone-only', async (t) => {
	const page = await componentPage(t);
	if (!page) return;
	await page.evaluate(() => {
		window.showChat({
			status: 'online', agentId: 'test', cwd: '/project', busy: true,
			queued: [], waitingPermissions: [], configOptions: [],
			readAloud: (item) => { window.readId = item.id; },
			items: [
				{ kind: 'user', id: 1, text: 'Keep these words', audio: { url: 'data:audio/wav,', seconds: 2 },
					segments: [{ main: true, text: 'Keep these words' }, { main: false, text: 'Background words' }] },
				{ kind: 'agent', id: 2, text: 'Checking' },
				{ kind: 'tool', id: 3, status: 'completed', title: 'Read file',
					rawInput: { toJSON() { window.formatted = true; return { path: 'report.md' }; } },
					content: [{ get type() { window.inspected = true; return 'diff'; }, path: 'report.md', oldText: 'before', newText: 'after' }] },
				{ kind: 'agent', id: 4, text: 'Checked' },
				{ kind: 'user', id: 5, text: 'Next', segments: [{ main: true, text: 'Next' }],
					attachments: [{ name: 'Build log', pasted: 'ok\n'.repeat(2000) }] },
				{ kind: 'agent', id: 6, text: 'Still streaming' }
			]
		});
	});
	// c53c5aa: old records kept the main transcript in both text and segments.
	const users = page.locator('.thread .user');
	const spoken = await users.first().innerText();
	assert.equal(spoken.match(/Keep these words/g)?.length, 1);
	assert.doesNotMatch(spoken, /Background words/);
	assert.equal(await users.first().getByLabel('Other voices').count(), 1);
	assert.equal(await users.last().getByLabel('Other voices').count(), 0);
	assert.equal(await users.last().locator('.pasted small').innerText(), 'Pasted text · 2001 lines');
	assert.equal(await page.evaluate(() => !!window.formatted), false, 'collapsed tools do not serialize their input');
	assert.equal(await page.evaluate(() => !!window.inspected), false, 'input already makes the row expandable');
	await page.getByRole('button', { name: 'Read file' }).click();
	assert.match(await page.locator('.tool .details').innerText(), /"path": "report.md"[^]*- before\s+\+ after/);

	// 3a4c1bd: the text before the tool and the still-streaming reply have no actions.
	const actions = () => page.locator('.thread .agent').evaluateAll((rows) =>
		rows.map((row) => Array.from(row.querySelectorAll('.msg-actions button'), (button) => button.ariaLabel)));
	const pair = ['Copy the reply', 'Read aloud'];
	assert.deepEqual(await actions(), [[], pair, []]);
	assert.equal(await page.locator('.working .dots i').count(), 3);
	await page.evaluate(() => window.finishReply());
	assert.equal(await page.locator('.working').count(), 0);
	assert.deepEqual(await actions(), [[], pair, pair]);
	await page.getByRole('button', { name: 'Read aloud' }).first().click();
	assert.equal(await page.evaluate(() => window.readId), 4);

	// f8e7edf: the later .round rule used to override the desktop display:none.
	const more = page.getByRole('button', { name: 'Attach, folder, model and more' });
	const attach = page.getByRole('button', { name: 'Attach images or files' });
	for (const width of [641, 640]) {
		await page.setViewportSize({ width, height: 750 });
		assert.equal(await more.isVisible(), width === 640);
		assert.equal(await attach.isVisible(), width === 641);
	}
	await more.click();
	assert.ok(await page.getByRole('dialog', { name: 'Attach and options' }).isVisible());
});

// 18c9a3a: the computer already started one download before settings opened.
test('one language installing leaves other voices selectable and downloads independent', async (t) => {
	const page = await componentPage(t);
	if (!page) return;
	await page.evaluate(() => {
		window.voices({
			status: 'online', computerSpeech: 'ready', speechInstalls: { en: { done: 1, total: 4 } },
			speechInfo: async () => ({ computer: 'en', languages: {
				en: { name: 'English', installed: false }, de: { name: 'German', installed: false, download: 1e6 },
				fr: { name: 'French', installed: true, voice: 'a', voices: ['a', 'b'].map((id) => ({ id, name: id, model: 'local' })) }
			} }),
			previewVoice(lang, voice) { window.preview = [lang, voice]; },
			installSpeech([lang]) { this.speechInstalls[lang] = { done: 3, total: 4 }; }
		});
	});
	const progress = (name) => page.getByRole('progressbar', { name: 'Getting ' + name }).getAttribute('aria-valuenow');
	assert.equal(await progress('English'), '25');
	await page.getByRole('combobox', { name: 'Voice for French' }).selectOption('b');
	assert.deepEqual(await page.evaluate(() => window.preview), ['fr', 'b']);
	await page.getByRole('listitem').filter({ hasText: 'German' }).getByRole('button', { name: 'Install' }).click();
	assert.equal(await progress('German'), '75');
	assert.equal(await progress('English'), '25');
});

// Three's external modules are replaced by a canvas that really clears on resize.
// WidgetFrame, the sandbox host, webacp.three's layout and its frame loop are real.
const three = `
	class ScenePart {
		position = { set() {} };
		target = this.position;
		shadow = { mapSize: this.position, camera: {} };
		add() {} update() {} addEventListener() {} updateProjectionMatrix() {}
		fromScene() { return {}; }
	}
	export { ScenePart as Scene, ScenePart as PMREMGenerator, ScenePart as RoomEnvironment, ScenePart as OrbitControls,
		ScenePart as PerspectiveCamera, ScenePart as HemisphereLight, ScenePart as DirectionalLight };
	export class WebGLRenderer {
		shadowMap = {};
		domElement = document.createElement('canvas');
		setPixelRatio() {}
		setSize(w, h) { this.domElement.width = w; this.domElement.height = h; }
		render() { this.domElement.getContext('2d').fillRect(0, 0, 1, 1); }
	}`;

test('a widget keeps input across code view and redraws an offscreen canvas when expanded', async (t) => {
	const page = await componentPage(t);
	if (!page) return;
	const host = readFileSync(new URL('../../../preview/src/w/host.js', import.meta.url), 'utf8');
	await page.route('https://preview.test/w/', (route) => route.fulfill({
		contentType: 'text/html', body: `<script>self.WEBACP_PARENTS = ['https://demo.test']; ${host}</script>`
	}));
	await page.route('https://cdn.jsdelivr.net/**', (route) => route.fulfill({
		contentType: 'text/javascript', headers: { 'Access-Control-Allow-Origin': '*' }, body: three
	}));
	await page.evaluate(() => window.widget(`
		<input aria-label="Draft"><div class="segmented" style="--bg:#fff;--accent:#03c"><button class="primary" aria-pressed="true">Selected</button></div>
		<div id="plot"></div>
		<style>html:not(.expanded) #plot { transform:translateY(2000px) }</style>
		<script>
			// 11a85e3: hold back the visible report to reproduce a late observer after expanding.
			window.IntersectionObserver = class extends IntersectionObserver {
				constructor(report) {
					super(entries => {
						if (entries[0].isIntersecting) return;
						report(entries);
						document.body.dataset.offscreen = 'yes';
					});
				}
			};
			webacp.three('#plot', { ground: false }).then(scene => {
				const c = scene.renderer.domElement;
				let ticks = 0;
				scene.frame(() => c.dataset.ticks = ++ticks);
				addEventListener('webacp:layout', () => {
					if (document.documentElement.classList.contains('expanded'))
						c.dataset.painted = c.getContext('2d').getImageData(0, 0, 1, 1).data[3];
				});
			});
		</script>`));
	const frame = page.frameLocator('iframe');
	const input = frame.getByRole('textbox', { name: 'Draft' });
	const selected = frame.getByRole('button', { name: 'Selected' });
	await selected.hover();
	assert.deepEqual(await selected.evaluate((button) => {
		const style = getComputedStyle(button);
		return [style.height, style.borderRadius, style.backgroundColor];
	}), ['32px', '8px', 'rgb(255, 255, 255)']);
	const action = (name) => page.getByRole('button', { name, exact: true }).click();
	// aa7dc47: hiding the frame must not destroy it.
	await input.fill('unsaved');
	await action('Show the code');
	assert.ok(await page.locator('pre.code').isVisible());
	assert.ok(await page.locator('iframe').isHidden());
	await action('Show the code');
	assert.equal(await input.inputValue(), 'unsaved');
	const ticks = () => frame.locator('body[data-offscreen] canvas').evaluate(async (c) => {
		const nextFrame = () => new Promise(requestAnimationFrame);
		await nextFrame(); // Drain a frame scheduled before the observer ran.
		const before = Number(c.dataset.ticks || 0);
		await nextFrame();
		await nextFrame();
		return Number(c.dataset.ticks || 0) - before;
	});
	assert.equal(await ticks(), 0, 'the offscreen loop has paused');
	await action('Larger');
	assert.equal(await frame.locator('canvas[data-painted]').getAttribute('data-painted'), '255', 'a pixel was drawn in the layout event');
	assert.equal(await input.inputValue(), 'unsaved');
	assert.equal(await ticks(), 2, 'the loop resumes even before the visibility report');
});

// A pending request kept over a reload is shown as not answered (not as a choice); asked again live, only the live card shows.
// A long message of the person's shows its first lines and opens on a tap.
test('a request left open by a reload gives way to the live one, and long messages open on a tap', async (t) => {
	const page = await componentPage(t);
	if (!page) return;
	await page.evaluate(() => {
		const option = { optionId: 'y', kind: 'allow_once', name: 'Allow' };
		window.showChat({
			status: 'online', agentId: 'test', cwd: '/project', busy: false,
			queued: [], waitingPermissions: [], configOptions: [], waitingCards: [],
			items: [
				{ kind: 'user', id: 1, text: Array.from({ length: 14 }, (_, i) => `Line ${i + 1}`).join('\n') },
				{ kind: 'permission', id: 2, rpcId: 1, callId: 'c1', title: 'Edit a.txt', options: [option], answer: 'webacp:reloaded' },
				{ kind: 'permission', id: 3, rpcId: 2, callId: 'c2', title: 'Edit b.txt', options: [option], answer: 'No answer (the page was reloaded)' },
				{ kind: 'permission', id: 4, rpcId: 9, callId: 'c1', title: 'Edit a.txt', options: [option] }
			]
		});
	});
	const expired = page.locator('.answered.expired');
	assert.equal(await expired.count(), 1, 'c1 is asked again live: only the live card');
	assert.match(await expired.innerText(), /Edit b\.txt[^]*Not answered: the page was reloaded/);
	assert.doesNotMatch(await expired.innerText(), /You chose/);
	assert.equal(await page.locator('.demo-request').count(), 1);

	const bubble = page.locator('.user .bubble');
	const clamped = await bubble.evaluate((b) => b.clientHeight);
	assert.ok(await bubble.evaluate((b) => b.classList.contains('clamped')));
	await page.getByRole('button', { name: 'Show more' }).click();
	assert.ok((await bubble.evaluate((b) => b.clientHeight)) > clamped, 'opened past its first lines');
	await page.getByRole('button', { name: 'Show less' }).click();
	assert.equal(await bubble.evaluate((b) => b.clientHeight), clamped);
});
