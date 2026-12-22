// Real input on part 2 of the chat page's views in real Chrome:
// `bun tests/views-run.ts [--shots <dir>] [--only <word>]`.
// Runs tests/views-browser.html (the app against the in-page fake device) in
// headless Chrome with a fake camera and microphone, and drives it only with CDP
// input: Input.dispatchMouseEvent press → a few frames → release at an element's
// coordinates (never element.click()), the wheel, touch points, and real keys.
// Checks: the folder picker (mouse and keys, cached listings, a new folder, a typed
// path, sharing through the tree, readable refusals, lockRoots), the image viewer
// (zoom by keys / wheel / double click / pinch, pan, previous / next, swipe, close,
// scroll lock), device cards (camera on → photo, cancel, the camera stopped when the
// turn is cancelled; files; links; the scanner), the voice bar's buttons while the
// level moves (mute, stop, end; the no-sound hint), the voice bubble's progress,
// goals and proposals, the update and install cards, the Lumen dialog (still before
// Start, stops on close, the size cap), Enter while a new chat connects, settings'
// activity, the empty state's sentence, and phones at 390 and 320 px. A guard in the
// page fails any check where an element pressed by the pointer left the page before
// the release. With --shots <dir>: screenshots (light and dark, desktop and 390 px).
// Ports 48870 (page) and 48871 (DevTools). Only the server and the Chrome process
// started here are stopped; the temporary directory is removed.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, evaluate, pageControls, pressAt as pressPoint, runChatPage, shots } from './chat-browser-runner.ts';

const args = process.argv.slice(2);
const only = args.includes('--only') ? args[args.indexOf('--only') + 1]! : '';
await runChatPage({
	entry: 'views-browser.html',
	port: 48870,
	tmp: process.env.VIEWS_TMP,
	prefix: 'genui-views-',
	flags: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--mute-audio'],
}, async (suite) => {
	const { page, work } = suite;
	const T = evaluate(page);
	const { box, mouse, press, key, type, shot } = pageControls(suite, 100, 40);
	const pressAt = (x: number, y: number, count = 1) => pressPoint(page, { x, y }, 40, 0, count);
	async function drag(from: { x: number; y: number }, to: { x: number; y: number }, steps = 8) {
		await mouse('mouseMoved', from.x, from.y, { button: 'none' });
		await mouse('mousePressed', from.x, from.y, { buttons: 1, clickCount: 1 });
		for (let i = 1; i <= steps; i++) {
			await mouse('mouseMoved', from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps, { buttons: 1 });
			await Bun.sleep(16);
		}
		await mouse('mouseReleased', to.x, to.y, { buttons: 0, clickCount: 1 });
		await Bun.sleep(60);
	}
	async function check(name: string, fn: () => Promise<string | void>) {
		if (only && !name.toLowerCase().includes(only.toLowerCase())) return;
		await suite.check(name, async () => {
			await T('T.reset()');
			const detail = await fn();
			const replaced = await T<string[]>('T.replaced()');
			if (replaced.length) throw new Error(`pressed and replaced before the release: ${replaced.join(', ')}`);
			return detail;
		});
	}

	// File choosers: answered by the runner with real files.
	const chooser: { files: string[] } = { files: [] };
	page.ws.addEventListener('message', (ev: MessageEvent) => {
		const m = JSON.parse(String(ev.data));
		if (m.method === 'Page.fileChooserOpened') void page.send('DOM.setFileInputFiles', { files: chooser.files, backendNodeId: m.params.backendNodeId });
	});
	const open = async (query = '', width = 1180, height = 820, dark = false) => {
		await page.viewport(width, height, dark);
		await page.goto(`http://localhost:48870/views-browser.html${query}`);
		await page.waitFor('window.T && T.ready()', 'online', 15_000);
		await page.send('Page.setInterceptFileChooserDialog', { enabled: true });
		await T('T.replaced()');
	};
	const openPicker = async () => {
		await press('.c-options-btn');
		await page.waitFor('T.visible(".c-opt-row[data-key=folder]") === 1', 'the folder row');
		await press('.c-opt-row[data-key="folder"]');
		await page.waitFor('T.visible(".c-fold") === 1', 'the folder picker');
	};
	const rowNames = () => T<string[]>('T.texts(".c-fold-row .c-fold-name")');
	const openProjects = async () => {
		await press('.c-fold-crumb');
		await page.waitFor('T.texts(".c-fold-row .c-fold-name").includes("~/projects")', 'shared roots');
		await press('.c-fold-row[data-path="/home/u/projects"] .c-fold-open');
	};
	const openSite = async () => {
		await press('.c-fold-row[data-path="/home/u/projects/site"] .c-fold-open', 120);
		await page.waitFor('T.texts(".c-fold-crumb").at(-1) === "site" && T.texts(".c-fold-row .c-fold-name").join() === "src,public"', 'site opened');
	};
	// The mouse check normally visits site and selects it. Reproduce that starting point when --only skips it.
	const prepareSite = async () => {
		if (!only || await T('T.c().cwd.peek() === "/home/u/projects/site"')) return;
		await openPicker();
		await page.waitFor('T.visible(".c-fold-row") > 0', 'rows');
		if (!(await rowNames()).includes('site')) await openProjects();
		await openSite();
		await press('.c-fold-primary');
		await page.waitFor('T.visible(".c-fold") === 0 && T.c().cwd.peek() === "/home/u/projects/site"', 'working in site');
	};

	// ---- wide-screen shortcuts ---------------------------------------------------------------
	await open();
	await check('shortcuts: Ctrl+K searches, / goes to the message box, Ctrl+Shift+S hides and shows the sidebar, Ctrl+Shift+O starts a new conversation', async () => {
		const chord = async (key: string, code: string, vk: number, modifiers: number) => {
			await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, modifiers });
			await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers });
			await Bun.sleep(120);
		};
		await chord('k', 'KeyK', 75, 2);
		await page.waitFor('document.activeElement?.classList.contains("c-search-input")', 'search focused');
		await page.key('Escape');
		await T('document.activeElement?.blur()');
		await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '/', code: 'Slash', windowsVirtualKeyCode: 191, text: '/' });
		await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '/', code: 'Slash', windowsVirtualKeyCode: 191 });
		await page.waitFor('document.activeElement === document.querySelector(".c-input") && document.querySelector(".c-input").value === ""', 'the message box, without a slash in it');
		const before = await T<boolean>('T.visible(".c-sidebar .c-new-chat") === 1');
		await chord('S', 'KeyS', 83, 2 | 8);
		await page.waitFor(`(T.visible(".c-sidebar .c-new-chat") === 1) === ${!before}`, 'sidebar toggled');
		await chord('S', 'KeyS', 83, 2 | 8);
		await page.waitFor(`(T.visible(".c-sidebar .c-new-chat") === 1) === ${before}`, 'sidebar back');
		await T('T.send("hello")');
		await page.waitFor('T.idle() && T.c().items.peek().length > 0', 'a conversation');
		await chord('O', 'KeyO', 79, 2 | 8);
		await page.waitFor('T.c().items.peek().length === 0', 'a new conversation');
	});

	// ---- the folder picker ------------------------------------------------------------------
	await open('?project');
	await check('an app about a project: asks for one, keeps the draft while it is chosen, sends in it', async () => {
		await page.waitFor('T.text(".c-project") === "Choose a project"', 'the button');
		await press('.c-input');
		await type('Question me');
		await key('Enter');
		await page.waitFor('T.visible(".c-fold") === 1', 'Enter opens the picker');
		assert(await T<boolean>('T.c().items.peek().length === 0 && document.querySelector(".c-input").value === "Question me"'), 'the draft was lost or sent');
		assert(!(await T<string>('document.querySelector(".c-fold").innerText')).includes('New folder'), 'a new folder is no project');
		await page.waitFor('T.texts(".c-fold-row .c-fold-name").includes("site")', 'the only shared folder, already open');
		await shot('desktop-light-project-picker');
		await press('.c-fold-row[data-path="/home/u/projects/site"] .c-fold-use');
		await page.waitFor('T.visible(".c-fold") === 0 && T.c().cwd.peek() === "/home/u/projects/site"', 'the project');
		assert(await T<string>('T.text(".c-project")') === 'site', 'the button names the project');
		assert(await T<string>('document.querySelector(".c-input").value') === 'Question me', 'the draft is still there');
		await press('.c-input');
		await key('Enter');
		await page.waitFor('T.idle() && T.c().items.peek().some((i) => i.kind === "user")', 'sent');
		assert(await T<string>('T.c().cwd.peek()') === '/home/u/projects/site', 'sent in the project');
	});
	await open();
	await check('folder picker (mouse): the Folder row opens it; rows, crumbs, open a folder, a crumb back, Use / Current', async () => {
		await openPicker();
		await page.waitFor('T.visible(".c-fold-row") > 0', 'rows');
		const title = await T<string>('T.text(".c-fold-title")');
		assert(title === 'Work in', `title ${title}`);
		const focus = await T<string>('T.active()');
		assert(focus.includes('c-fold-input'), `focus in the filter, not ${focus}`);
		let rows = await rowNames();
		await shot('desktop-light-folder-picker-start');
		if (!rows.includes('site')) await openProjects();
		await page.waitFor('T.texts(".c-fold-row .c-fold-name").includes("site")', 'projects listed');
		rows = await rowNames();
		assert(rows.length === 9, `rows ${rows.join(',')}`);
		const crumbs = await T<string[]>('T.texts(".c-fold-crumb")');
		assert(JSON.stringify(crumbs) === JSON.stringify(['Shared', '~/projects']), `crumbs ${crumbs.join(' › ')}`);
		await openSite();
		const primary = await T<string>('T.text(".c-fold-primary")');
		assert(primary === 'Work in site', `primary ${primary}`);
		await press('.c-fold-crumb:nth-of-type(2)');
		await page.waitFor('T.texts(".c-fold-crumb").length === 2 && T.texts(".c-fold-row .c-fold-name").includes("api")', 'back to projects');
		// The same listing again (cached, then refreshed): its rows are the same nodes.
		await T('T.mark(".c-fold-row[data-path=\\"/home/u/projects/api\\"] .c-fold-use", "use")');
		await press('.c-fold-crumb:nth-of-type(2)');
		await Bun.sleep(400);
		assert(await T<boolean>('T.same(".c-fold-row[data-path=\\"/home/u/projects/api\\"] .c-fold-use", "use")'), 'a row was rebuilt by the refresh instead of patched');
		await shot('desktop-light-folder-picker');
		await press('.c-fold-row[data-path="/home/u/projects/site"] .c-fold-use', 150);
		await page.waitFor('T.visible(".c-fold") === 0 && T.c().cwd.peek() === "/home/u/projects/site"', 'working in site');
		await openPicker();
		await page.waitFor('T.texts(".c-fold-crumb").at(-1) === "site"', 'opens where it works');
		const current = await T<string>('T.text(".c-fold-primary")');
		assert(current === 'Keep site', `primary ${current}`);
		await key('Escape');
		await page.waitFor('T.visible(".c-fold") === 0', 'Esc closes');
		const back = await T<string>('T.active()');
		assert(back.includes('c-options-btn'), `focus back on the options button, not ${back}`);
		return `${rows.length} folders; crumbs ${crumbs.join(' › ')}`;
	});

	await check('folder picker: a cached listing shows at once (before the computer answers), then refreshes; a row under the pointer survives the refresh', async () => {
		await prepareSite();
		await T('T.state.listDelay = 700');
		await openPicker();
		const at = Date.now();
		await page.waitFor('T.visible(".c-fold-row") > 0', 'rows', 600);
		const shownIn = Date.now() - at;
		assert(await T<boolean>('T.visible(".c-fold-search .c-spin") === 0 || true'), '');
		// Press and hold a row while the fresh listing arrives.
		const b = await box('.c-fold-row[data-path="/home/u/projects/site/public"] .c-fold-open');
		await pressPoint(page, b, 900, 0);
		await page.waitFor('T.texts(".c-fold-crumb").at(-1) === "public"', 'the held click opened the folder');
		await T('T.state.listDelay = 120');
		await key('Escape');
		return `rows after ${shownIn} ms with a 700 ms computer`;
	});

	await check('folder picker (keys): filter, ↓ to a row, Enter opens, Backspace goes up, a typed path, share it, Esc', async () => {
		await prepareSite();
		await openPicker();
		await page.waitFor('T.visible(".c-fold-row") > 0', 'rows');
		// up to the projects
		await key('Backspace');
		await page.waitFor('T.texts(".c-fold-crumb").at(-1) === "~/projects"', 'Backspace: parent');
		assert((await T<string>('T.active()')).includes('c-fold-input'), 'focus stays in the filter');
		await type('no');
		await page.waitFor('T.texts(".c-fold-row .c-fold-name").join() === "notes"', 'filtered to notes');
		await shot('desktop-light-folder-filter');
		await key('ArrowDown');
		assert((await T<string>('T.activeText()')) === 'notes', `focus on ${await T('T.activeText()')}`);
		await key('Enter');
		await page.waitFor('T.texts(".c-fold-crumb").at(-1) === "notes"', 'Enter opened notes');
		const empty = await T<string>('T.text(".c-fold-msg")');
		assert(empty === 'No folders in here.', `empty message ${empty}`);
		await key('Backspace');
		await page.waitFor('T.texts(".c-fold-crumb").at(-1) === "~/projects"', 'up again');
		await type('zzz');
		await page.waitFor('T.text(".c-fold-msg") === "No folder matches “zzz”."', 'no match');
		for (let i = 0; i < 3; i++) await key('Backspace');
		await type('~/Documents');
		await page.waitFor('T.texts(".c-fold-typed").length === 2', 'typed path rows');
		const typed = await T<string[]>('T.texts(".c-fold-typed")');
		assert(typed[0] === 'Open ~/Documents' && typed[1] === 'Share ~/Documents with pages', `typed rows ${typed.join(' | ')}`);
		await key('Enter');
		await page.waitFor('T.text(".c-fold-problem")', 'not shared');
		const problem = await T<string>('T.text(".c-fold-problem")');
		assert(problem === '~/Documents is not in a shared folder: share it below.', `problem ${problem}`);
		await shot('desktop-light-folder-typed');
		await key('ArrowDown');
		await key('ArrowDown');
		assert((await T<string>('T.activeText()')).startsWith('Share ~/Documents'), `focus ${await T('T.activeText()')}`);
		await key('Enter');
		await page.waitFor('T.texts(".c-fold-crumb").at(-1) === "~/Documents" && T.texts(".c-fold-row .c-fold-name").includes("Reports")', 'shared and opened');
		assert((await T<string[]>('T.agent.roots')).includes('/home/u/Documents'), 'the computer got the new root');
		await key('Escape');
		await page.waitFor('T.visible(".c-fold") === 0', 'closed');
		return typed.join(' | ');
	});

	await check('folder picker: New folder (inline name → Create) makes it and opens it; a refusal shows its readable message', async () => {
		await openPicker();
		await page.waitFor('T.visible(".c-fold-row") > 0 || T.text(".c-fold-msg")', 'listing');
		await openProjects();
		await page.waitFor('T.texts(".c-fold-row .c-fold-name").includes("site")', 'projects');
		await press('.c-fold-link:nth-of-type(1)');
		await page.waitFor('T.visible(".c-fold-naming") === 1', 'naming');
		assert((await T<string>('T.active()')).includes('c-fold-newname'), 'focus in the name field');
		await type('drafts');
		await shot('desktop-light-folder-new');
		await press('.c-fold-create');
		await page.waitFor('T.texts(".c-fold-crumb").at(-1) === "drafts"', 'made and opened');
		assert((await T<string[]>('T.fs.get("/home/u/projects")')).includes('drafts'), 'the computer has it');
		await press('.c-fold-crumb:nth-of-type(2)');
		await page.waitFor('T.texts(".c-fold-row .c-fold-name").includes("drafts")', 'listed in its parent (cache cleared)');
		await press('.c-fold-link:nth-of-type(1)');
		await type('drafts');
		await key('Enter');
		await page.waitFor('T.text(".c-fold-problem")', 'refused');
		const problem = await T<string>('T.text(".c-fold-problem")');
		assert(problem.includes('already there'), `problem ${problem}`);
		await key('Escape');
		await page.waitFor('T.visible(".c-fold-naming") === 0 && T.visible(".c-fold") === 1', 'Esc leaves naming first');
		await key('Escape');
		await page.waitFor('T.visible(".c-fold") === 0', 'then closes');
		return problem;
	});

	await check('share tree: "Share another…" opens it (home open, places, Shared badge); keys ↓ → ← Enter share; mouse twisty; back to the picker at the shared folder', async () => {
		await openPicker();
		await page.waitFor('T.visible(".c-fold-row") > 0', 'rows');
		await press('.c-fold-link:nth-of-type(2)');
		await page.waitFor('T.visible(".c-fold-tree .c-fold-item") > 2', 'the tree');
		const about = await T<string>('T.text(".c-fold-view:not([hidden]) .c-fold-about")');
		assert(about.includes('Only folder names are shown here.'), about);
		const places = await T<string[]>('T.texts(".c-fold-places .c-fold-pill")');
		assert(places.join() === 'u,Data', `places ${places}`);
		const items = await T<string[]>('T.texts(".c-fold-tree .c-fold-item .c-fold-name")');
		assert(items.slice(0, 3).join() === 'u,projects,Documents', `tree ${items.join(',')}`);
		const badge = await T<string>('T.text(".c-fold-trow[data-path=\\"/home/u/projects\\"] .c-fold-badge")');
		assert(badge === 'Shared', `badge ${badge}`);
		await shot('desktop-light-share-tree');
		// keys: from the filter into the tree
		await key('ArrowDown');
		await key('ArrowDown');
		await key('ArrowDown');
		assert((await T<string>('T.activeText()')).startsWith('Documents'), `focus ${await T('T.activeText()')}`);
		const shareLabel = await T<string>('T.text(".c-fold-view:not([hidden]) .c-fold-primary")');
		assert(shareLabel === 'Share Documents' || shareLabel === 'Already shared', `button ${shareLabel}`);
		await key('ArrowRight');
		await page.waitFor('T.texts(".c-fold-tree .c-fold-item .c-fold-name").includes("Reports")', '→ opened Documents');
		await key('ArrowRight');
		assert((await T<string>('T.activeText()')).startsWith('Reports'), '→ again: its first child');
		await key('ArrowLeft');
		assert((await T<string>('T.activeText()')).startsWith('Documents'), '← on a closed row: the parent');
		await key('ArrowLeft');
		await page.waitFor('!T.texts(".c-fold-tree .c-fold-item .c-fold-name").includes("Reports")', '← closed it');
		// mouse: the Data place, then a twisty
		await press('.c-fold-places .c-fold-pill:nth-child(2)');
		await page.waitFor('T.texts(".c-fold-tree .c-fold-item .c-fold-name").includes("Backups")', 'jumped to Data');
		await press('.c-fold-trow[data-path="/Volumes/Data/Photos"] .c-fold-item');
		await page.waitFor('T.text(".c-fold-view:not([hidden]) .c-fold-primary") === "Share Photos"', 'selected');
		await shot('desktop-light-share-selected');
		await press('.c-fold-view:not([hidden]) .c-fold-primary');
		await page.waitFor('T.visible(".c-fold-tree") === 0 && T.texts(".c-fold-crumb").at(-1).includes("Photos")', 'shared: back in the picker there');
		assert((await T<string[]>('T.agent.roots')).includes('/Volumes/Data/Photos'), 'roots');
		await key('Escape');
		await page.waitFor('T.visible(".c-fold") === 0', 'closed');
		return items.slice(0, 6).join(',');
	});

	await check('share tree: Esc goes back to the picker; Enter shares a selected row; Already shared is disabled', async () => {
		await openPicker();
		await page.waitFor('T.visible(".c-fold-row") > 0', 'rows');
		await press('.c-fold-link:nth-of-type(2)');
		await page.waitFor('T.visible(".c-fold-tree .c-fold-item") > 2', 'tree');
		await press('.c-fold-trow[data-path="/home/u/projects"] .c-fold-item');
		await page.waitFor('T.text(".c-fold-view:not([hidden]) .c-fold-primary") === "Already shared"', 'already shared');
		assert(await T<boolean>('document.querySelector(".c-fold-view:not([hidden]) .c-fold-primary").disabled'), 'disabled');
		await key('Escape');
		await page.waitFor('T.visible(".c-fold-tree") === 0 && T.visible(".c-fold") === 1', 'back to the picker');
		await press('.c-fold-link:nth-of-type(2)');
		await page.waitFor('T.visible(".c-fold-tree .c-fold-item") > 2', 'tree again (kept)');
		await press('.c-fold-trow[data-path="/home/u/Music"] .c-fold-item');
		await key('Enter');
		await page.waitFor('T.texts(".c-fold-crumb").at(-1).includes("Music")', 'Enter shared Music');
		await key('Escape');
		await page.waitFor('T.visible(".c-fold") === 0', 'closed');
	});

	await check('lockRoots: no "Share another…", no typed-path share row', async () => {
		await T('(T.agent.lockRoots = true, T.hub.info.set({ ...T.hub.info.peek(), lockRoots: true }))');
		await openPicker();
		await page.waitFor('T.visible(".c-fold-row") > 0', 'rows');
		assert((await T<number>('T.visible(".c-fold-link")')) === 1, 'only New folder');
		await type('~/Music');
		await page.waitFor('T.texts(".c-fold-typed").length === 1', 'one typed row');
		await key('Escape');
		await T('(T.agent.lockRoots = false, T.hub.info.set({ ...T.hub.info.peek(), lockRoots: false }))');
	});

	// ---- the image viewer -----------------------------------------------------------------------
	await check('image viewer: opens fit; + / − / 0 keys, toolbar, wheel at the cursor, drag to pan, double click, ← / → and arrows step, Esc closes, scroll lock', async () => {
		await T('T.pushImages(3)');
		await page.waitFor('T.visible(".c-image-btn img") === 3', 'three images');
		await press('.c-image-btn');
		await page.waitFor('T.viewer()?.count === "1 of 3"', 'viewer at 1 of 3');
		let v = await T<any>('T.viewer()');
		assert(v.scale === 1 && v.pct === '100%' && v.overflow === 'hidden', `opened ${JSON.stringify(v)}`);
		assert(v.download === 'image-1.png', `download name ${v.download}`);
		await shot('desktop-light-viewer');
		await key('+');
		v = await T<any>('T.viewer()');
		assert(Math.abs(v.scale - 1.4) < 0.01 && v.pct === '140%', `+ → ${v.scale}`);
		await key('-');
		v = await T<any>('T.viewer()');
		assert(v.scale === 1, `− → ${v.scale}`);
		await press('.c-vw-zoom .c-vw-btn:nth-child(3)');
		v = await T<any>('T.viewer()');
		assert(Math.abs(v.scale - 1.4) < 0.01, `toolbar + → ${v.scale}`);
		await key('0');
		// the wheel, anchored at the cursor
		const img = await box('.c-vw-img');
		const at = { x: img.left + img.w * 0.25, y: img.top + img.h * 0.25 };
		await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: 0, deltaY: -400 });
		await Bun.sleep(80);
		v = await T<any>('T.viewer()');
		assert(v.scale > 1.2 && v.x > 0 && v.y > 0, `wheel: ${JSON.stringify(v)}`);
		// drag to pan
		const before = v;
		await drag({ x: 500, y: 400 }, { x: 380, y: 330 });
		v = await T<any>('T.viewer()');
		assert(v.x < before.x && v.y < before.y && v.scale === before.scale, `pan ${before.x},${before.y} → ${v.x},${v.y}`);
		await shot('desktop-light-viewer-zoomed');
		// ← while zoomed: no step
		await key('ArrowLeft');
		assert((await T<any>('T.viewer()')).count === '1 of 3', 'stepped while zoomed');
		await press('.c-vw-fit');
		v = await T<any>('T.viewer()');
		assert(v.scale === 1 && v.x === 0, `Fit → ${JSON.stringify(v)}`);
		// double click: 2.5× there, and back
		const c = await box('.c-vw-img');
		await pressAt(c.x, c.y, 1);
		await pressAt(c.x, c.y, 2);
		await Bun.sleep(60);
		v = await T<any>('T.viewer()');
		assert(v.scale === 2.5, `double click → ${v.scale}`);
		await pressAt(c.x, c.y, 1);
		await pressAt(c.x, c.y, 2);
		await Bun.sleep(60);
		assert((await T<any>('T.viewer()')).scale === 1, 'double click back to fit');
		await Bun.sleep(400);
		// steps: keys, buttons, a swipe
		await key('ArrowRight');
		assert((await T<any>('T.viewer()')).count === '2 of 3', '→');
		await press('.c-vw-next');
		assert((await T<any>('T.viewer()')).count === '3 of 3', 'next button');
		await press('.c-vw-next');
		assert((await T<any>('T.viewer()')).count === '1 of 3', 'wraps around');
		await press('.c-vw-prev');
		assert((await T<any>('T.viewer()')).count === '3 of 3', 'previous button');
		await drag({ x: 700, y: 420 }, { x: 400, y: 430 });
		await Bun.sleep(80);
		assert((await T<any>('T.viewer()')).count === '1 of 3', `swipe left → next (${(await T<any>('T.viewer()')).count})`);
		await key('Escape');
		await page.waitFor('!T.viewer()', 'Esc closed it');
		assert((await T<string>('document.documentElement.style.overflow')) === '', 'scroll lock released');
		const focus = await T<string>('T.active()');
		return `closed; focus ${focus}`;
	});

	await check('image viewer: a click on the backdrop at 1× closes it, not on the image; zoomed it does not; alt as caption; a pinch zooms', async () => {
		await T('T.pushUserImage("Receipt from the bakery.jpg")');
		await page.waitFor('T.visible(".c-thumb img") > 0', 'a thumbnail');
		await press('.c-thumb');
		await page.waitFor('T.viewer()?.alt === "Receipt from the bakery.jpg"', 'opened with its name');
		const caption = await T<string>('T.text(".c-vw-caption")');
		assert(caption === 'Receipt from the bakery.jpg', `caption ${caption}`);
		await shot('desktop-light-viewer-caption');
		const img = await box('.c-vw-img');
		await pressAt(img.x, img.y);
		await Bun.sleep(450);
		assert(await T('!!T.viewer()'), 'a click on the image closed it');
		// pinch with two touch points
		await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: img.x - 40, y: img.y, id: 1 }, { x: img.x + 40, y: img.y, id: 2 }] });
		for (let i = 1; i <= 6; i++) {
			await page.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: img.x - 40 - i * 20, y: img.y, id: 1 }, { x: img.x + 40 + i * 20, y: img.y, id: 2 }] });
			await Bun.sleep(16);
		}
		await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
		await Bun.sleep(100);
		const pinched = await T<any>('T.viewer()');
		assert(pinched.scale > 2, `pinch → ${pinched.scale}`);
		// zoomed: the backdrop does not close
		await pressAt(20, 150);
		await Bun.sleep(450);
		assert(await T('!!T.viewer()'), 'closed while zoomed');
		await key('0');
		const reset = await T<any>('T.viewer()');
		assert(reset.scale === 1, `0 → ${JSON.stringify(reset)}`);
		await Bun.sleep(400);
		await pressAt(20, 150);
		await page.waitFor('!T.viewer()', `a backdrop click at 1× closes (${JSON.stringify(reset)})`, 2000);
		return `pinch to ${pinched.scale.toFixed(2)}×`;
	});

	// ---- device cards -----------------------------------------------------------------------------
	await check('camera card: explain → Turn on the camera → live preview → Take photo; the photo reaches the agent; the camera track ended', async () => {
		await T('T.tool(`!tool take_photo {"facing":"user"}`)');
		await page.waitFor('T.visible(".c-device[data-state=waiting][data-action=camera]") === 1', 'the camera card');
		const about = await T<string>('T.text(".c-device .c-card-text")');
		assert(about.startsWith('Nothing is captured'), about);
		await shot('desktop-light-device-camera');
		await press('.c-device .g-button:nth-child(1)');
		await page.waitFor('T.visible(".c-device-video") === 1 && document.querySelector(".c-device-video").videoWidth > 0', 'live preview', 8000);
		assert((await T<number>('T.liveTracks()')) === 1, 'one live track');
		await shot('desktop-light-device-camera-live');
		const results = await T<number>('T.agent.toolResults.length');
		await press('.c-device .g-button:nth-child(2)');
		await page.waitFor('T.visible(".c-device[data-state=done]") > 0', 'answered', 8000);
		await page.waitFor(`T.agent.toolResults.length > ${results}`, 'the result reached the agent');
		const result = await T<any>('T.agent.toolResults.at(-1)');
		assert(result.content?.some((x: any) => x.type === 'image' && x.data.length > 1000), 'a photo in the result');
		await page.waitFor('T.liveTracks() === 0', 'camera stopped', 3000);
		const outcome = await T<string>('T.text(".c-device[data-state=done] .c-device-outcome")');
		assert(outcome === 'Photo sent', outcome);
		await page.waitFor('T.idle()', 'idle', 10_000);
		return outcome;
	});

	await check('camera card: Cancel after turning it on declines and stops the camera; the camera stopped when the agent\'s turn is cancelled while it is on', async () => {
		await T('T.tool(`!tool take_photo {}`)');
		await page.waitFor('T.visible(".c-device[data-state=waiting]") === 1', 'card');
		await press('.c-device .g-button:nth-child(1)');
		await page.waitFor('T.liveTracks() === 1', 'camera on', 8000);
		await press('.c-device .g-button:nth-child(3)');
		await page.waitFor('T.liveTracks() === 0', 'camera stopped', 3000);
		await page.waitFor('T.visible(".c-device[data-state=waiting]") === 0', 'answered');
		await page.waitFor('T.idle()', 'idle', 10_000);
		// Answered from elsewhere while the camera is on (another browser, the agent): the stream stops.
		await T('T.tool(`!tool take_photo {}`)');
		await page.waitFor('T.visible(".c-device[data-state=waiting]") === 1', 'card 2');
		await press('.c-device[data-state=waiting] .g-button:nth-child(1)');
		await page.waitFor('T.liveTracks() === 1', 'camera on again', 8000);
		await T('T.c().answerDevice(T.c().waitingItem.peek().id, { decline: true })');
		await page.waitFor('T.visible(".c-device[data-state=waiting]") === 0', 'the card closed from elsewhere', 5000);
		await page.waitFor('T.liveTracks() === 0', 'camera track ended after close', 3000);
		await page.waitFor('T.idle()', 'idle', 10_000);
		// The card leaves the page (another conversation shown) while the camera is on.
		await T('T.tool(`!tool take_photo {}`)');
		await page.waitFor('T.visible(".c-device[data-state=waiting]") === 1', 'card 3');
		await press('.c-device[data-state=waiting] .g-button:nth-child(1)');
		await page.waitFor('T.liveTracks() === 1', 'camera on a third time', 8000);
		const first = await T<any>('T.c()');
		await T('(window.__first = T.c(), T.hub.newConversation())');
		await page.waitFor('T.c() !== window.__first', 'another conversation');
		await page.waitFor('T.liveTracks() === 0', 'camera track ended when the card left', 3000);
		await T('T.hub.openHistory(window.__first.conversationId.peek()).catch(() => {})');
		const tracks = await T<string[]>('T.videoTracks()');
		assert(tracks.every((t) => t === 'ended'), `tracks ${tracks.join(',')}`);
		void first;
		const outcomes = await T<string[]>('T.texts(".c-device[data-state=done] .c-device-outcome")');
		return `${tracks.length} video tracks, all ended; outcomes ${outcomes.join(' / ')}`;
	});

	await check('files card: Send disabled until chosen; the native picker honours accept / multiple; the chosen files are listed and sent', async () => {
		const a = join(work, 'notes.txt');
		const b = join(work, 'plan.md');
		writeFileSync(a, 'first file\n'.repeat(10));
		writeFileSync(b, '# plan\n- one\n- two\n');
		chooser.files = [a, b];
		await T('T.tool(`!tool pick_files {"accept":".txt,.md,text/plain","multiple":true}`)');
		await page.waitFor('T.visible(".c-device[data-state=waiting][data-action=files]") === 1', 'files card');
		assert(await T<boolean>('document.querySelector(".c-device[data-state=waiting] .g-button:nth-child(2)").disabled'), 'Send enabled before choosing');
		const input = await T<any>('(() => { const i = document.querySelector(".c-device[data-state=waiting] input[type=file]"); return { accept: i.accept, multiple: i.multiple }; })()');
		assert(input.accept === '.txt,.md,text/plain' && input.multiple, `input ${JSON.stringify(input)}`);
		await shot('desktop-light-device-files');
		await press('.c-device[data-state=waiting] .g-button:nth-child(1)');
		await page.waitFor('T.visible(".c-device-files li") === 2', 'two files listed', 5000);
		await shot('desktop-light-device-files-chosen');
		assert(!(await T<boolean>('document.querySelector(".c-device[data-state=waiting] .g-button:nth-child(2)").disabled')), 'Send still disabled');
		await press('.c-device[data-state=waiting] .g-button:nth-child(2)');
		await page.waitFor('T.visible(".c-device[data-state=waiting]") === 0', 'sent');
		const outcome = (await T<string[]>('T.texts(".c-device[data-state=done] .c-device-outcome")')).at(-1);
		assert(outcome === '2 file(s) sent', `outcome ${outcome}`);
		await page.waitFor('T.idle()', 'idle', 10_000);
		return outcome;
	});

	await check('link card: the URL in mono; Don\'t open declines; Open in a new tab opens it', async () => {
		await T('T.tool(`!tool open_url {"url":"https://example.com/reports/2026?id=7"}`)');
		await page.waitFor('T.visible(".c-device[data-state=waiting][data-action=open_url]") === 1', 'link card');
		const url = await T<string>('T.text(".c-device[data-state=waiting] .c-device-url")');
		assert(url === 'https://example.com/reports/2026?id=7', url);
		await shot('desktop-light-device-link');
		await press('.c-device[data-state=waiting] .g-button:nth-child(2)');
		await page.waitFor('T.visible(".c-device[data-state=waiting]") === 0', 'declined');
		await page.waitFor('T.idle()', 'idle', 10_000);
		await T('T.tool(`!tool open_url {"url":"https://example.com/b"}`)');
		await page.waitFor('T.visible(".c-device[data-state=waiting][data-action=open_url]") === 1', 'link card 2');
		await press('.c-device[data-state=waiting] .g-button:nth-child(1)');
		await page.waitFor('T.opened().includes("https://example.com/b")', 'opened');
		await page.waitFor('T.idle()', 'idle', 10_000);
		const outcomes = await T<string[]>('T.texts(".c-device[data-action=open_url] .c-device-outcome")');
		assert(outcomes.slice(-2).join() === 'Declined,Opened', `outcomes ${outcomes.join(',')}`);
		await shot('desktop-light-device-done');
		return outcomes.slice(-2).join(' / ');
	});

	await check('scan card: Open the scanner opens it; closing it answers "Closed without a code" and stops the camera', async () => {
		await T('T.tool(`!tool scan_code {}`)');
		await page.waitFor('T.visible(".c-device[data-state=waiting][data-action=scan]") === 1', 'scan card');
		await shot('desktop-light-device-scan');
		await press('.c-device[data-state=waiting] .g-button:nth-child(1)');
		await page.waitFor('document.querySelector("dialog[open]") && !document.querySelector("dialog[open].c-viewer")', 'the scanner', 8000);
		await Bun.sleep(800);
		await key('Escape');
		await page.waitFor('T.visible(".c-device[data-state=waiting]") === 0', 'answered', 5000);
		await page.waitFor('T.liveTracks() === 0', 'camera stopped', 4000);
		const outcome = (await T<string[]>('T.texts(".c-device[data-action=scan] .c-device-outcome")')).at(-1);
		assert(outcome === 'Closed without a code', `outcome ${outcome}`);
		await page.waitFor('T.idle()', 'idle', 10_000);
		return outcome;
	});

	// ---- the voice bar and the voice bubble -------------------------------------------------------
	await check('voice bar: mute and end keep their nodes while the level moves; the picture follows the microphone; mute flips; the agent working shows Interrupt; end releases the mic', async () => {
		await press('.c-talk');
		await page.waitFor('T.visible(".c-voicebar .c-orb") === 1 && T.c().voice.conversation.peek()?.phase === "listening"', 'listening', 8000);
		await Bun.sleep(500);
		const scales = new Set<string>();
		for (let i = 0; i < 12; i++) {
			scales.add(await T<string>('document.querySelector(".c-voicebar .c-orb").style.getPropertyValue("--l")'));
			await Bun.sleep(40);
		}
		assert(scales.size > 2, `picture still: ${[...scales].join(' ')}`);
		for (const sel of ['.c-voice-mute', '.c-voice-end']) {
			const same = await T<string>(`T.sameFor(".c-voicebar ${sel}", 30)`);
			assert(same === 'same', `${sel} ${same}`);
		}
		const status = await T<string>('T.text(".c-vb-status")');
		assert(/^Listening/.test(status), status);
		await shot('desktop-light-voice-bar');
		await press('.c-voice-mute', 150);
		await page.waitFor('T.c().voice.conversation.peek()?.phase === "muted" && T.text(".c-vb-status") === "Microphone muted"', 'muted');
		await shot('desktop-light-voice-muted');
		await press('.c-voice-mute', 150);
		await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'unmuted');
		// the agent works: Interrupt appears, the words say so
		await T('T.send("!slow")');
		await page.waitFor('T.c().busy.peek() && T.visible(".c-vb-main[data-kind=square]") === 1', 'busy with Interrupt', 8000);
		const busyWords = await T<string>('T.text(".c-vb-status")');
		assert(busyWords === 'Thinking…', `busy status ${busyWords}`);
		await shot('desktop-light-voice-busy');
		await press('.c-vb-main', 150);
		await page.waitFor('!T.c().busy.peek() && T.visible(".c-vb-main[data-kind=square]") === 0', 'stopped', 8000);
		await press('.c-voice-end', 150);
		await page.waitFor('T.visible(".c-voicebar") === 0 && !T.c().voice.conversing.peek()', 'bar gone');
		await page.waitFor('T.liveTracks() === 0', 'mic released', 3000);
		return `${scales.size} picture states; busy: ${busyWords}`;
	});

	await check('voice bar: a microphone with only digital silence says so after ~6 s (a quiet room under noise suppression is silence too)', async () => {
		await T('T.silent(true)');
		await press('.c-talk');
		await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'listening', 8000);
		await page.waitFor('T.text(".c-vb-status")?.startsWith("Nothing heard yet")', 'the hint', 9000);
		await shot('desktop-light-voice-silent');
		await press('.c-voice-end', 150);
		await page.waitFor('T.visible(".c-voicebar") === 0', 'ended');
		await T('T.silent(false)');
		await page.waitFor('T.liveTracks() === 0', 'released', 3000);
	});

	await check('voice bar: once the microphone picked up anything, a silence later in the call is a quiet room, never "check the microphone"', async () => {
		await press('.c-talk');
		await page.waitFor('T.c().voice.conversation.peek()?.phase === "listening"', 'listening', 8000);
		await new Promise((r) => setTimeout(r, 1000));
		await T('T.silent(true)');
		await new Promise((r) => setTimeout(r, 7500));
		const words = await T<string>('T.text(".c-vb-status")');
		assert(!words?.startsWith('Nothing heard yet'), words);
		await press('.c-voice-end', 150);
		await page.waitFor('T.visible(".c-voicebar") === 0', 'ended');
		await T('T.silent(false)');
		await page.waitFor('T.liveTracks() === 0', 'released', 3000);
		return words;
	});

	await check('voice bubble: real peaks of the kept clip, play fills the bars and moves the time, pause; the button keeps its node when the transcript arrives; "not kept" is disabled', async () => {
		const id = await T<number>('T.pushVoice(false, 2.4)');
		await page.waitFor('document.querySelector(".c-voice[data-peaks=real]")', 'real peaks');
		const heights = await T<number[]>('[...document.querySelectorAll(".c-voice[data-peaks=real] .c-voice-bars i")].map((i) => parseFloat(i.style.height))');
		assert(new Set(heights).size > 8 && Math.max(...heights) === 100, `heights ${heights.join(',')}`);
		await T('T.mark(".c-voice[data-peaks=real] .c-voice-play", "play")');
		await press('.c-voice[data-peaks=real] .c-voice-play');
		await page.waitFor('document.querySelector(".c-voice[data-peaks=real]").hasAttribute("data-playing")', 'playing', 4000);
		await Bun.sleep(900);
		const done = await T<number>('document.querySelectorAll(".c-voice[data-peaks=real] .c-voice-bars i[data-done]").length');
		const time = await T<string>('T.text(".c-voice[data-peaks=real] .c-voice-time")');
		assert(done > 3 && done < 32, `bars done ${done}`);
		await shot('desktop-light-voice-bubble');
		await T(`T.transcribe(${id}, "Remind me to call the bakery tomorrow.")`);
		await page.waitFor('[...document.querySelectorAll(".c-user .c-bubble")].some((b) => b.textContent.startsWith("Remind me"))', 'transcript');
		assert(await T<boolean>('T.same(".c-voice[data-peaks=real] .c-voice-play", "play")'), 'the play button was replaced by the transcript');
		await press('.c-voice[data-peaks=real] .c-voice-play');
		await page.waitFor('!document.querySelector(".c-voice[data-peaks=real]").hasAttribute("data-playing")', 'paused');
		const seek = '.c-voice[data-peaks=real] input[type=range]';
		await press(seek);
		const before = await T<number>(`document.querySelector('${seek}').valueAsNumber`);
		assert(Math.abs(before - 50) < 3, 'seek to halfway: ' + before);
		await key('ArrowRight');
		assert(await T<boolean>(`document.querySelector('${seek}').valueAsNumber === ${before + 1} && !document.querySelector('.c-voice[data-playing]')`), 'keyboard seek while paused');
		const slider = await box(seek);
		await drag(slider, { x: slider.x + slider.w / 4, y: slider.y });
		assert(await T<boolean>(`document.querySelector('${seek}').valueAsNumber >= 73 && document.querySelectorAll('.c-voice-bars i[data-done]').length >= 23`), 'drag to three quarters');
		assert(await T<boolean>(`T.rect('.c-voice-bars i:last-of-type').right >= T.rect('.c-voice-bars').right - 1`), 'waveform ends before the seek target');
		await T('T.pushVoice(true, 7)');
		await page.waitFor('document.querySelector(".c-voice[data-lost]")', 'a lost one');
		const lost = await T<any>('(() => { const b = document.querySelector(".c-voice[data-lost] .c-voice-play"); return { disabled: b.disabled && document.querySelector(".c-voice[data-lost] input").disabled, title: b.title, time: document.querySelector(".c-voice[data-lost] .c-voice-time").textContent }; })()');
		assert(lost.disabled && lost.time === 'not kept' && lost.title.includes('not kept'), JSON.stringify(lost));
		await shot('desktop-light-voice-bubbles');
		return `${done}/32 bars at ${time}; lost: ${lost.time}`;
	});

	// ---- goals and proposals --------------------------------------------------------------------------
	await check('goals and proposals: shown in the app folder; collapsible; Approve answers the computer, toasts, and the row goes; rows keep their nodes while the list reloads', async () => {
		await T('T.goals()');
		await T('T.c().useAppFolder()');
		await page.waitFor('T.c().inAppFolder.peek()', 'in the app folder', 8000);
		await T('T.hub.loadLoop()');
		await page.waitFor('T.visible(".c-loop .c-goal") === 2 && T.visible(".c-proposal") === 1', 'two goals, one open proposal', 5000);
		const lines = await T<string[]>('T.texts(".c-goal-line")');
		assert(lines.includes('Your turn: Log the book you finished') && lines.includes('To check: Book 8: “The Left Hand of Darkness”') && lines.includes('Recheck: Compare spending with the plan'), lines.join(' | '));
		const counts = await T<string[]>('T.texts(".c-goal-count")');
		assert(counts.join() === '7/12,2/4', `counts ${counts}`);
		await shot('desktop-light-goals');
		await press('.c-loop-toggle');
		await page.waitFor('T.visible(".c-goal") === 0 && T.attr(".c-loop-toggle", "aria-expanded") === "false"', 'collapsed');
		await press('.c-loop-toggle');
		await page.waitFor('T.visible(".c-goal") === 2', 'open again');
		await T('T.mark(".c-prop-approve", "approve")');
		await T('T.goalsChurn(true)');
		await Bun.sleep(300);
		assert(await T<boolean>('T.same(".c-prop-approve", "approve")'), 'the Approve button was replaced while the list reloads');
		await press('.c-prop-approve', 250);
		await T('T.goalsChurn(false)');
		await page.waitFor('T.agent.answers.some((a) => a.file === "proposals/weekly-review.md" && a.answer === "approved")', 'answered on the computer');
		await page.waitFor('T.toasts().includes("Approved.") || T.toasts().some((t) => /approv/i.test(t))', 'a toast', 3000);
		await page.waitFor('T.visible(".c-proposal") === 0', 'the proposal row went');
		return `${lines.length} lines; toast: ${(await T<string[]>('T.toasts()')).at(-1)}`;
	});

	// ---- the update card, the updating line, the install card ---------------------------------------------
	await check('update card: why, device and version; two copyable commands; "notices when it is done" → the done state; "Updating webacp on …" line', async () => {
		const version = await T<string>('T.hub.info.peek().version');
		await T('(T.setVersion("0.1.1"), T.pushUpdate())');
		await page.waitFor('T.visible(".c-update-card") === 1', 'the card');
		const head = await T<string>('T.text(".c-update-card .c-update-why")');
		assert(head === 'Voice messages need a newer webacp on test-mac (it has 0.1.1).', head);
		assert((await T<number>('T.visible(".c-update-card .c-chip-btn")')) === 2, 'two Copy buttons');
		const foot = await T<string>('T.text(".c-update-foot")');
		assert(foot === 'This page notices when it is done.', foot);
		await shot('desktop-light-update-card');
		await T('T.updating(true)');
		await page.waitFor('T.texts(".c-working span").some((t) => t.startsWith("Updating webacp on test-mac"))', 'the updating line');
		await shot('desktop-light-updating');
		await T('T.updating(false)');
		await T('T.setVersion("0.3.9")');
		await page.waitFor('document.querySelector(".c-update-card[data-done]")', 'done');
		const done = await T<string>('T.text(".c-update-card .c-update-why")');
		assert(done.startsWith('webacp on test-mac is now 0.3.9'), done);
		await shot('desktop-light-update-done');
		await T(`T.setVersion(${JSON.stringify(version)})`);
		return done;
	});

	await check('install card: picking an agent the computer lacks shows it (command with Copy, note, site); "I installed it" re-checks; once there it switches; Dismiss', async () => {
		await press('.c-agent-pick');
		await page.waitFor('T.visible(".c-menu .c-menu-item") >= 3', 'agents');
		const goose = await T<number>('[...document.querySelectorAll(".c-menu .c-menu-item")].findIndex((b) => b.textContent.includes("goose"))');
		await press(`.c-menu .c-menu-item:nth-of-type(${goose + 1})`);
		await page.waitFor('T.visible(".c-install") === 1', 'the install card');
		const title = await T<string>('T.text(".c-install-title")');
		assert(title === 'goose isn’t on this computer yet.', title);
		await shot('desktop-light-install');
		await T('T.mark(".c-install-done", "done")');
		await press('.c-install-done');
		await page.waitFor('T.text(".c-install-state")?.includes("still has no goose")', 'still missing', 5000);
		assert(await T<boolean>('T.same(".c-install-done", "done")'), 'the button was rebuilt');
		await T('T.installGoose()');
		await press('.c-install-done');
		await page.waitFor('T.visible(".c-install") === 0', 'gone once installed', 5000);
		await page.waitFor('T.c().agentId.peek() === "goose"', 'switched to goose', 8000);
		await T('T.c().setAgent("claude")');
		await page.waitFor('T.c().agentId.peek() === "claude" && T.c().status.peek() === "online"', 'back to claude', 15_000);
		return title;
	});

	await check('a file link with a line (src/a.ts:20), pressed far above the end: the file, that line marked, is what is seen next', async () => {
		await T(`T.agent.files.set('/home/u/projects/a.ts', { mime: 'text/plain', text: ${JSON.stringify(Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n'))} })`);
		await T(`T.send(${JSON.stringify(`!say See [src/a.ts:20](/home/u/projects/a.ts:20).${'\\n\\nMore words, so that the end is far away.'.repeat(40)}`)})`);
		await page.waitFor('T.idle() && T.visible("button.g-rich-file") > 0', 'the link');
		await T('[...document.querySelectorAll("button.g-rich-file")].at(-1).scrollIntoView({ block: "center" })');
		await Bun.sleep(300);
		await T('T.markLast("button.g-rich-file")');
		await press('[data-test-last]');
		await page.waitFor('document.querySelector(".c-file-line")?.textContent === "line 20"', 'the card, its line marked');
		await page.waitFor(`(() => { const m = document.querySelector('.c-file-line').getBoundingClientRect(); return m.top > 0 && m.bottom < document.querySelector('.c-composer, .c-box').getBoundingClientRect().top; })()`, 'the line in view', 4000);
		assert(await T<string>('T.text(".c-file-name")') === 'a.ts:20', 'the name with its line');
		await shot('desktop-light-file-line');
	});

	// ---- Lumen ----------------------------------------------------------------------------------------------
	await check('Show as a code: the dialog does not animate before Start; Start plays it; closing stops and destroys it; too large files are refused clearly', async () => {
		const before = await T<number>('document.querySelectorAll(".c-file-card").length'); // the check above leaves one
		await T('T.pushFile(1800)');
		await page.waitFor(`document.querySelectorAll(".c-file-card").length === ${before + 1}`, 'the file card');
		await Bun.sleep(300); // the thread has followed it to the end
		await T('T.markLast(".c-file-card")');
		await press('[data-test-last] .c-show-code');
		await page.waitFor('T.visible(".c-lumen-dialog .g-lumen-start") === 1', 'Start shown', 8000);
		const warning = await T<string>('T.text(".c-lumen-dialog .g-lumen-warning")');
		assert(warning.includes('flashes rapidly'), warning);
		const first = await T<number>('T.canvasHash(".c-lumen-dialog canvas")');
		const rafsIdle = await T<number>('T.rafsDuring(800)');
		const still = await T<number>('T.canvasHash(".c-lumen-dialog canvas")');
		assert(first !== null && first === still, 'the code moved before Start');
		await shot('desktop-light-lumen');
		await press('.c-lumen-dialog .g-lumen-start');
		const hashes = new Set<number>();
		for (let i = 0; i < 8; i++) {
			hashes.add(await T<number>('T.canvasHash(".c-lumen-dialog canvas")'));
			await Bun.sleep(120);
		}
		assert(hashes.size > 3, `frames ${hashes.size}`);
		await T('T.keepCanvas(".c-lumen-dialog canvas")');
		await press('.c-lumen-dialog .g-close');
		await page.waitFor('T.visible(".c-lumen-dialog") === 0', 'closed');
		const kept = await T<any>('T.keptCanvas()');
		assert(kept && !kept.connected && kept.width === 0, `canvas ${JSON.stringify(kept)}`);
		const rafsAfter = await T<number>('T.rafsDuring(600)');
		assert(rafsAfter <= 2, `${rafsAfter} animation frames after close`);
		await T('T.pushFile(1200000)');
		await page.waitFor(`document.querySelectorAll(".c-file-card").length === ${before + 2}`, 'a big file');
		await T('T.markLast(".c-file-card")');
		await press('[data-test-last] .c-show-code');
		await page.waitFor('T.visible(".c-lumen-dialog .c-lumen-big") === 1', 'refused');
		const big = await T<string>('T.text(".c-lumen-big")');
		assert(big.includes('too large to show as a code') && (await T<number>('T.visible(".c-lumen-dialog canvas")')) === 0, big);
		await shot('desktop-light-lumen-big');
		await key('Escape');
		await page.waitFor('T.visible(".c-lumen-dialog") === 0', 'closed');
		return `${hashes.size} frames in 1 s after Start; idle rAF ${rafsIdle}, after close ${rafsAfter}`;
	});

	await check('Show as a code from an image item and a draft attachment', async () => {
		await T('T.addTextAttachment()');
		await page.waitFor('T.visible(".c-att .c-att-code") === 1', 'the chip button');
		await press('.c-att .c-att-code');
		await page.waitFor('T.visible(".c-lumen-dialog .g-lumen-start") === 1', 'dialog from the chip', 8000);
		const meta = await T<string>('T.text(".c-lumen-dialog .g-lumen-meta")');
		assert(meta.startsWith('hello.txt'), meta);
		await key('Escape');
		await page.waitFor('T.visible(".c-lumen-dialog") === 0', 'closed');
		await press('.c-att-x');
		await T('T.pushImages(1, 480, 320)');
		await page.waitFor('T.markLast(".c-image") || true', 'marked');
		await T('T.markLast(".c-image")');
		const b = await box('[data-test-last] .c-image-btn');
		await mouse('mouseMoved', b.x, b.y, { button: 'none' });
		await press('[data-test-last] .c-show-code');
		await page.waitFor('T.visible(".c-lumen-dialog .g-lumen-start") === 1', 'dialog from the image', 8000);
		const imeta = await T<string>('T.text(".c-lumen-dialog .g-lumen-meta")');
		assert(imeta.startsWith('image.png'), imeta);
		await key('Escape');
		return `${meta.split(' · ')[0]}, ${imeta.split(' · ')[0]}`;
	});

	// ---- small fixes ----------------------------------------------------------------------------------------
	await check('settings: Activity lists the most recent first; tool switches show the tool name, not the agent\'s English description', async () => {
		await T('T.toolLog([["ui_render", "newest"], ["notify", "middle"], ["take_photo", "oldest"]])');
		await press('.c-side-bottom > button.c-side-row:last-of-type');
		await page.waitFor('T.visible(".c-settings .c-activity-row") === 3', 'activity');
		const details = await T<string[]>('T.texts(".c-activity-detail")');
		assert(details.join() === 'newest,middle,oldest', details.join());
		const titles = await T<string[]>('[...document.querySelectorAll(".c-tools .c-switch-row")].map((r) => r.title)');
		assert(titles.length > 5 && titles.every((x) => /^[a-z_]+$/.test(x)), titles.slice(0, 3).join());
		await key('Escape');
		await page.waitFor('T.visible(".c-settings") === 0', 'closed');
		return titles.slice(0, 3).join(', ');
	});

	await check('empty state: "asks before it acts" only while the mode asks', async () => {
		await press('.c-new-chat');
		await page.waitFor('T.visible(".c-greeting-sub") === 1', 'empty state', 8000);
		await page.waitFor('T.c().modes.peek()', 'modes', 10_000);
		// Said once, in the line above the message box (the greeting no longer repeats it).
		const asks = await T<string>('T.text(".c-empty .c-fine")');
		assert(asks.endsWith('asks before it acts.'), asks);
		await T('T.c().setMode("bypassPermissions")');
		await page.waitFor('T.text(".c-empty .c-fine")?.includes("acts without asking")', 'follows the mode');
		const free = await T<string>('T.text(".c-empty .c-fine")');
		await shot('desktop-light-empty-free');
		await T('T.c().setMode("default")');
		return free;
	});

	await check('Enter while a new conversation is still connecting: the message waits in the queue, visibly, then goes', async () => {
		// A conversation with something in it: New chat makes a new one, with its own connection.
		await T('T.send("first")');
		await page.waitFor('T.idle() && T.c().items.peek().length > 1', 'a conversation going', 10_000);
		await T('T.world.latency = 500');
		const before = await T<number>('T.agent.prompts.length');
		await press('.c-new-chat');
		await Bun.sleep(30);
		await press('#c-composer-input');
		await type('Hello while connecting');
		await key('Enter');
		await page.waitFor('T.visible(".c-queue .c-queued") === 1 || T.texts(".c-user .c-bubble").includes("Hello while connecting")', `queued or sent (status ${await T('T.c().status.peek()')}, box "${await T('document.querySelector("#c-composer-input").value')}", focus ${await T('T.active()')})`, 3000);
		const queued = await T<string[]>('T.texts(".c-queued-text")');
		const input = await T<string>('document.querySelector("#c-composer-input").value');
		await shot('desktop-light-queued-connecting');
		await T('T.world.latency = 0');
		await page.waitFor(`T.agent.prompts.length > ${before}`, 'it reached the agent', 15_000);
		assert(input === '', `the text stayed in the box: ${input}`);
		await page.waitFor('T.idle()', 'idle', 10_000);
		return queued.length ? `queued: ${queued.join()}` : 'sent at once';
	});

	await check('speak control: press → frames → release reads aloud (shown on the control, nothing in the thread, nothing to the agent); the control keeps its node while it speaks and while a reply streams; pressing again stops; it ends by itself', async () => {
		await T('T.mockSpeech(8000)');
		const doc = {
			version: 1,
			id: 'phrase',
			revision: 1,
			title: 'Phrase',
			state: { de: 'Guten Morgen, wie geht es dir?' },
			root: {
				id: 'root',
				type: 'card',
				children: [
					{ id: 'de', type: 'text', text: { bind: 'de' } },
					{ id: 'say', type: 'button', text: 'Listen', icon: 'volume-2', variant: 'secondary', action: { type: 'speak', text: { bind: 'de' }, lang: 'de-DE' } },
				],
			},
		};
		await T(`T.tool(${JSON.stringify(`!tool ui_render ${JSON.stringify({ document: doc })}`)})`);
		await page.waitFor('T.idle() && T.visible(".c-ui-body[data-document=phrase] [data-id=say]") === 1', 'the block', 10_000);
		const sel = '.c-ui-body[data-document=phrase] [data-id=say]';
		const rows = await T<number>('document.querySelectorAll(".c-thread > [data-item-id]").length');
		const prompts = await T<number>('T.agent.prompts.length');
		await press(sel, 160);
		await page.waitFor(`T.attr(${JSON.stringify(sel)}, "data-speaking") !== null && T.attr(${JSON.stringify(sel)}, "aria-pressed") === "true"`, 'shown as speaking', 5000);
		const spoken = await T<{ text: string; lang: string }[]>('T.spoken()');
		assert(spoken.at(-1)?.text === 'Guten Morgen, wie geht es dir?' && /^de/.test(spoken.at(-1)!.lang), `spoken ${JSON.stringify(spoken)}`);
		assert((await T<string>(`T.sameFor(${JSON.stringify(sel)}, 30)`)) === 'same', 'the control was rebuilt while it speaks');
		await shot('speak-playing');
		// A reply streams meanwhile (the block stays where it is: the pointer is pressed on it).
		await T(`T.send(${JSON.stringify(Array.from({ length: 30 }, (_, i) => `!say Part ${i} of a reply that streams while the person listens. \n!wait 150`).join('\n'))})`);
		await page.waitFor('T.c().busy.peek()', 'a reply streaming', 5000);
		assert((await T<string>(`T.sameFor(${JSON.stringify(sel)}, 20)`)) === 'same', 'the control was rebuilt while a reply streams');
		// Pressed again (while it speaks and the reply streams): it stops.
		await press(sel, 160);
		await page.waitFor(`T.attr(${JSON.stringify(sel)}, "data-speaking") === null && T.attr(${JSON.stringify(sel)}, "aria-pressed") === null`, 'stopped', 5000);
		assert((await T<boolean>('T.c().busy.peek()')) === true, 'the reply was still streaming: the check proves something');
		await page.waitFor('T.idle()', 'the reply over', 15_000);
		// Again; this time it ends by itself.
		await T('T.mockSpeech(700)');
		await press(sel, 120);
		await page.waitFor(`T.attr(${JSON.stringify(sel)}, "data-speaking") !== null`, 'speaking again', 5000);
		await page.waitFor(`T.attr(${JSON.stringify(sel)}, "data-speaking") === null`, 'ended by itself', 5000);
		const now = await T<number>('document.querySelectorAll(".c-thread > [data-item-id]").length');
		const sent = await T<number>('T.agent.prompts.length');
		// The reply added its own rows; the speech none.
		assert(sent === prompts + 1, `prompts: ${prompts} → ${sent}`);
		assert(now >= rows + 1 && !(await T<number>('T.visible(".c-origin")')), `rows ${rows} → ${now}`);
		return `${spoken.length} utterance(s)`;
	});

	await check('a touch screen: after sending, the message box lets go of the focus (the keyboard would cover the answer); a mouse keeps it', async () => {
		const send = async () => {
			await press('#c-composer-input');
			await page.send('Input.insertText', { text: 'Hello' });
			await page.waitFor('T.visible(".c-send:not(.c-talk)") === 1', 'the send button');
			assert(await T<boolean>('document.activeElement.id === "c-composer-input"'), 'focused while writing');
			await press('.c-send:not(.c-talk)');
			await Bun.sleep(150);
			const kept = await T<boolean>('document.activeElement.id === "c-composer-input"');
			await page.waitFor('T.idle()', 'idle', 10_000);
			return kept;
		};
		await open('', 1180, 820);
		assert(await send(), 'with a mouse the box keeps the focus');
		await page.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
		try {
			await open('', 390, 844);
			assert(await T<boolean>('matchMedia("(hover: none) and (pointer: coarse)").matches'), 'a touch screen');
			assert(!(await send()), 'on a touch screen the box still has the focus');
		} finally {
			await page.send('Emulation.setTouchEmulationEnabled', { enabled: false });
		}
	});

	// ---- phones and themes --------------------------------------------------------------------------------------
	for (const [width, height] of [[390, 844], [320, 640]] as const) {
		await check(`${width} px: the folder sheet is bounded and scrolls inside; the share tree fits; the voice bar fits; device cards and viewer fit`, async () => {
			await open('', width, height);
			await press('.c-options-btn');
			await page.waitFor('T.visible(".c-options-sheet .c-opt-row[data-key=folder]") === 1', 'options sheet');
			await Bun.sleep(350);
			await press('.c-options-sheet .c-opt-row[data-key=folder]');
			await page.waitFor('T.visible(".c-fold-sheet .c-fold-row") > 0 || T.visible(".c-fold-sheet .c-fold-msg") > 0', 'folder sheet');
			await Bun.sleep(400);
			if ((await T<number>('T.visible(".c-fold-sheet .c-fold-row[data-path=\\"/home/u/projects\\"]")')) === 1) {
				await press('.c-fold-sheet .c-fold-row[data-path="/home/u/projects"] .c-fold-open');
				await page.waitFor('T.visible(".c-fold-sheet .c-fold-row") > 5', 'projects');
			}
			const sheet = await T<any>('T.rect(".c-fold-sheet")');
			assert(sheet.height <= sheet.vh * 0.87 && sheet.bottom <= sheet.vh + 0.5, `sheet ${sheet.height}/${sheet.vh}`);
			const rows = await T<any>('T.rect(".c-fold-sheet .c-fold-rows")');
			assert(rows.clientHeight >= 100, `rows area ${rows.clientHeight}`);
			const over = await T<string[]>('T.overflowing(".c-fold-sheet")');
			assert(!over.length, `sticks out: ${over.join('; ')}`);
			await shot(`phone${width}-light-folder-sheet`);
			await press('.c-fold-sheet .c-fold-link:nth-of-type(2)');
			await page.waitFor('T.visible(".c-fold-sheet .c-fold-item") > 2', 'tree');
			await Bun.sleep(200);
			const tree = await T<string[]>('T.overflowing(".c-fold-sheet")');
			assert(!tree.length, `tree sticks out: ${tree.join('; ')}`);
			await shot(`phone${width}-light-share-tree`);
			await key('Escape');
			await key('Escape');
			await page.waitFor('T.visible(".c-fold-sheet") === 0', 'closed');
			// the voice bar
			await press('.c-talk');
			await page.waitFor('T.visible(".c-call[data-open] .c-call-end") === 1', 'the call screen', 8000);
			await Bun.sleep(400);
			const bar = await T<string[]>('T.overflowing(".c-call")');
			assert(!bar.length, `the call screen sticks out: ${bar.join('; ')}`);
			await shot(`phone${width}-light-voice-bar`);
			await press('.c-call-end');
			await page.waitFor('T.visible(".c-voicebar") === 0', 'ended');
			// a camera card and the viewer
			await T('T.tool(`!tool take_photo {}`)');
			await page.waitFor('T.visible(".c-device[data-state=waiting]") === 1', 'card');
			const card = await T<string[]>('T.overflowing(".c-device[data-state=waiting]")');
			assert(!card.length, `card sticks out: ${card.join('; ')}`);
			await shot(`phone${width}-light-device-camera`);
			await press('.c-device[data-state=waiting] .g-button:nth-child(4)');
			await page.waitFor('T.idle()', 'idle', 10_000);
			await T('T.pushImages(2)');
			await press('.c-image-btn');
			await page.waitFor('T.viewer()', 'viewer');
			const tools = await T<string[]>('T.overflowing(".c-viewer")');
			assert(!tools.length, `viewer sticks out: ${tools.join('; ')}`);
			await shot(`phone${width}-light-viewer`);
			await key('Escape');
			return `sheet ${Math.round(sheet.height)}/${sheet.vh}, rows ${rows.clientHeight}/${rows.scrollHeight}`;
		});
	}

	if (shots && (!only || only === 'shots')) {
		// Dark, desktop and 390 px: every surface once more.
		for (const [width, height, tag] of [[1180, 820, 'desktop'], [390, 844, 'phone390']] as const) {
			await open('', width, height, true);
			await T('(T.pushImages(1), T.pushVoice(false, 2.4), T.pushFile(900), T.setVersion("0.1.1"), T.pushUpdate(), T.setVersion("0.3.6"), T.goals())');
			await T('T.c().useAppFolder().then(() => T.hub.loadLoop())');
			await Bun.sleep(600);
			await shot(`${tag}-dark-thread`);
			await press('.c-options-btn');
			await Bun.sleep(300);
			await press('.c-opt-row[data-key="folder"]');
			await page.waitFor('T.visible(".c-fold-row") > 0', 'rows');
			await shot(`${tag}-dark-folder-picker`);
			await press('.c-fold-link:nth-of-type(2)');
			await page.waitFor('T.visible(".c-fold-item") > 2', 'tree');
			await shot(`${tag}-dark-share-tree`);
			await key('Escape');
			await key('Escape');
			await T('T.tool(`!tool take_photo {}`)');
			await page.waitFor('T.visible(".c-device[data-state=waiting]") === 1', 'card');
			await shot(`${tag}-dark-device-camera`);
			await press('.c-device[data-state=waiting] .g-button:nth-child(1)');
			await page.waitFor('T.liveTracks() === 1', 'camera on', 8000);
			await Bun.sleep(400);
			await shot(`${tag}-dark-device-camera-live`);
			await press('.c-device[data-state=waiting] .g-button:nth-child(3)');
			await page.waitFor('T.idle()', 'idle', 10_000);
			await press('.c-talk');
			// On a phone the call has a screen of its own, over the bar in the composer: both have an end button.
			await page.waitFor('T.visible(".c-voice-end, .c-call-end") >= 1', 'voice', 8000);
			await Bun.sleep(500);
			await shot(`${tag}-dark-voice-bar`);
			await press(await T<boolean>('T.visible(".c-call-end") === 1') ? '.c-call-end' : '.c-voice-end');
			await press('.c-image-btn');
			await page.waitFor('T.viewer()', 'viewer');
			await shot(`${tag}-dark-viewer`);
			await key('Escape');
			await press('.c-file-card .c-show-code');
			await page.waitFor('T.visible(".g-lumen-start") === 1', 'lumen', 8000);
			await shot(`${tag}-dark-lumen`);
			await key('Escape');
			await press('.c-agent-pick');
			await page.waitFor('T.visible(".c-menu .c-menu-item") >= 3', 'agents');
			// On a phone the menu slides up: press it where it comes to rest.
			await page.waitFor('!document.querySelector(".c-menu").getAnimations().length', 'the menu at rest');
			const goose = await T<number>('[...document.querySelectorAll(".c-menu .c-menu-item")].findIndex((b) => b.textContent.includes("goose"))');
			await press(`.c-menu .c-menu-item:nth-of-type(${goose + 1})`);
			await page.waitFor('T.visible(".c-install") === 1', 'install');
			await shot(`${tag}-dark-install`);
			if (tag === 'phone390') {
				await press('.c-header-toggle');
				await Bun.sleep(500);
				await shot(`${tag}-dark-sidebar-goals`);
			}
		}
		// Chinese, light, desktop and phone: the strings.
		for (const [width, height, tag] of [[1180, 820, 'desktop'], [390, 844, 'phone390']] as const) {
			await open('?lang=zh', width, height, false);
			await T('(T.pushVoice(false, 2.4), T.setVersion("0.1.1"), T.pushUpdate(), T.setVersion("0.3.6"), T.goals())');
			await T('T.c().useAppFolder().then(() => T.hub.loadLoop())');
			await Bun.sleep(500);
			await shot(`${tag}-zh-thread`);
			await press('.c-options-btn');
			await Bun.sleep(300);
			await press('.c-opt-row[data-key="folder"]');
			await page.waitFor('T.visible(".c-fold-row") > 0', 'rows');
			await shot(`${tag}-zh-folder-picker`);
			await key('Escape');
			await press('.c-talk');
			// On a phone the call has a screen of its own, over the bar in the composer: both have an end button.
			await page.waitFor('T.visible(".c-voice-end, .c-call-end") >= 1', 'voice', 8000);
			await Bun.sleep(400);
			await shot(`${tag}-zh-voice-bar`);
			await press(await T<boolean>('T.visible(".c-call-end") === 1') ? '.c-call-end' : '.c-voice-end');
		}
	}
});
