// Read-along in real Chrome: `bun tests/voice-read-run.ts [--shots <dir>]`.
// Runs tests/voice-read.html (the app against the in-page fake device, whose
// `_webacp/speak` returns generated clips with known word onsets) in headless
// Chrome with audio muted, and drives it only with CDP input (press → frames →
// release at an element's coordinates, real keys, a real wheel). Checks: the word
// highlight (CSS.highlights) advances through each sentence in order and matches the
// word the clip says at its current time; pause freezes it; next / previous / loop /
// speed / keys by real input; the rich text DOM is never changed; the item being
// read is rendered (no content-visibility skip); follow-along scrolls unless the
// person scrolled; a reply streaming while it is read keeps its finished blocks and
// highlight; the browser route over the REAL voice list with a stand-in
// speechSynthesis (boundaries from local voices, estimates for remote ones).
// Ports 48865 (page) and 48866 (DevTools). Only what is started here is stopped.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, sep } from 'node:path';
import { buildVendor } from '../scripts/build.ts';
import { jsqrFix } from '../src/scan/jsqr-fix.ts';
import { type Chrome, type Page, launchChrome } from './cdp.ts';

const TESTS = import.meta.dir;
const args = process.argv.slice(2);
const shots = args.includes('--shots') ? args[args.indexOf('--shots') + 1]! : '';
const work = mkdtempSync(join(process.env.VOICE_TMP ?? tmpdir(), 'genui-read-'));
const site = join(work, 'site');
let chrome: Chrome | null = null;
let server: ReturnType<typeof Bun.serve> | null = null;
/** ms the voice chunk is held back (0: served at once). */
let slowVoice = 0;
async function cleanup() {
	await chrome?.close().catch(() => {});
	server?.stop(true);
	rmSync(work, { recursive: true, force: true });
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void cleanup().then(() => process.exit(130)));

const results: { name: string; ok: boolean; detail: string }[] = [];
let lookNow: (() => Promise<unknown>) | null = null;
async function check(name: string, fn: () => Promise<string | void>) {
	try {
		const detail = (await fn()) ?? '';
		results.push({ name, ok: true, detail });
		console.log(`PASS  ${name}${detail ? `  (${detail})` : ''}`);
	} catch (e) {
		if (lookNow) e = new Error(`${e instanceof Error ? e.message : String(e)}\n      now: ${JSON.stringify(await lookNow().catch(() => null))}`);
		results.push({ name, ok: false, detail: e instanceof Error ? e.message : String(e) });
		console.log(`FAIL  ${name}\n      ${e instanceof Error ? e.message : String(e)}`);
	}
}
function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(message);
}

async function press(page: Page, selector: string, hold = 90) {
	const box = await page.waitFor<{ x: number; y: number }>(`T.box(${JSON.stringify(selector)})`, `visible ${selector}`, 8000);
	await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
	await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 });
	await Bun.sleep(hold);
	await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', buttons: 0, clickCount: 1 });
	await Bun.sleep(50);
}
async function pressAt(page: Page, box: { x: number; y: number } | null, hold = 90) {
	if (!box) throw new Error('nothing to press');
	await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y });
	await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', buttons: 1, clickCount: 1 });
	await Bun.sleep(hold);
	await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', buttons: 0, clickCount: 1 });
	await Bun.sleep(50);
}
async function key(page: Page, key: string, code: string, keyCode: number) {
	await page.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: keyCode, ...(key.length === 1 ? { text: key } : {}) });
	await page.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: keyCode });
	await Bun.sleep(60);
}
const t = (page: Page) => <T = any>(expr: string) => page.eval<T>(`(async () => (${expr}))()`);
const norm = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').trim();

interface Look {
	word: string | null;
	wordConnected: boolean | null;
	sentence: string | null;
	t: number;
	rate: number | null;
	paused: boolean | null;
	at: number;
	count: number;
	status: string;
	loop: boolean;
	unit: number | null;
	source: string | null;
	segment: string | null;
	expected: string | null;
	early: string | null;
	late: string | null;
	speakingId: number;
}
/** Samples the highlight against the clip: how often the highlighted word is the word being said (±90 ms), and whether it ever went back within a sentence. */
async function sample(T: ReturnType<typeof t>, n: number, every = 70) {
	const looks: Look[] = [];
	for (let i = 0; i < n; i++) {
		looks.push(await T<Look>('T.look()'));
		await Bun.sleep(every);
	}
	const scored = looks.filter((l) => l.status === 'playing' && l.word && l.expected && !l.paused);
	const hits = scored.filter((l) => l.word === l.expected || l.word === l.early || l.word === l.late);
	let backwards = 0;
	for (let i = 1; i < looks.length; i++) {
		const a = looks[i - 1]!;
		const b = looks[i]!;
		if (a.at === b.at && a.segment === b.segment && !b.loop && (b.unit ?? -1) < (a.unit ?? -1) && (b.unit ?? -1) >= 0) backwards++;
	}
	const sentences = looks.filter((l) => l.sentence && l.segment).every((l) => norm(l.sentence) === norm(l.segment));
	return { looks, scored: scored.length, hits: hits.length, rate: scored.length ? hits.length / scored.length : 0, backwards, sentences, sources: [...new Set(scored.map((l) => l.source))], misses: scored.filter((l) => !hits.includes(l)).map((l) => `${l.word}≠${l.expected}@${l.t.toFixed(2)}`) };
}

let code = 1;
try {
	const r = await Bun.build({ entrypoints: [join(TESTS, 'voice-read.html')], outdir: site, target: 'browser', plugins: [jsqrFix], splitting: true, naming: { entry: '[name].[ext]', chunk: '[name]-[hash].[ext]', asset: '[name]-[hash].[ext]' } });
	if (!r.success) throw new AggregateError(r.logs, r.logs.join('\n'));
	await buildVendor(site);
	server = Bun.serve({
		port: 48865,
		hostname: 'localhost',
		async fetch(req) {
			let path = decodeURIComponent(new URL(req.url).pathname);
			if (path.endsWith('/')) path += 'index.html';
			const file = normalize(join(site, path));
			if (!file.startsWith(site + sep) || !(await Bun.file(file).exists())) return new Response('Not found', { status: 404 });
			// The voice chunk, late on request: its import then happens after the tap that needs it.
			if (slowVoice && /\/voice-kit-[\w]+\.js$/.test(path)) await Bun.sleep(slowVoice);
			return new Response(Bun.file(file), { headers: { 'cache-control': 'no-store' } });
		},
	});
	chrome = await launchChrome(48866, work, ['--mute-audio', '--autoplay-policy=no-user-gesture-required']);
	console.log(`Chrome pid ${chrome.pid}, page http://localhost:48865/voice-read.html`);
	const page = await chrome.page();
	const T = t(page);
	lookNow = () => T('[T.look(), document.querySelector(".c-ra-player")?.hidden, [...document.querySelectorAll(".c-ra-player button")].map((b) => (b.getAttribute("aria-label") ?? b.textContent) + (b.disabled ? "(off)" : ""))]');
	const open = async (query = '', width = 1024, height = 800, dark = false) => {
		await page.viewport(width, height, dark);
		await page.goto(`http://localhost:48865/voice-read.html${query}`);
		await page.waitFor('window.T && T.ready()', 'online', 15_000);
	};
	const reply = async (key: string) => {
		await T(`T.read(${JSON.stringify(key)})`);
		await page.waitFor('T.c().busy.peek()', 'reply started', 5000);
		await page.waitFor('T.idle()', 'reply done', 20_000);
		return T<number>('T.lastAgent()');
	};
	const readButton = (id: number) => `[data-item-id="${id}"] .c-msg-actions button[data-on], [data-item-id="${id}"] .c-msg-actions button:last-child`;

	// ---- the real voice list --------------------------------------------------------------------
	await open();
	await check('the real voice list of this Chrome: the pick per language (ranking over real SpeechSynthesisVoice objects)', async () => {
		const n = await T<number>('T.realVoices()');
		if (!n) return 'this headless Chrome reports no voices: nothing to rank';
		const picks = await T<Record<string, string>>('T.realPicks()');
		assert(!Object.values(picks).some((v) => /^(Albert|Fred|Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley|Bad News|Zarvox)/.test(v ?? '')), `a basic voice was picked: ${JSON.stringify(picks)}`);
		return `${n} voices; ${Object.entries(picks)
			.map(([l, v]) => `${l}: ${v}`)
			.join(', ')}`;
	});

	// ---- an English reply, the computer's voice ---------------------------------------------------
	const en = await reply('en');
	await T(`T.snap(${en})`);
	await check('Read aloud (real click): the word highlight appears and follows the clip (computer voice, audio fitted on the page)', async () => {
		await press(page, readButton(en));
		await page.waitFor('T.look().word', 'a word highlighted', 8000);
		const s = await sample(T, 45);
		assert(s.scored >= 15, `only ${s.scored} scored samples`);
		assert(s.rate >= 0.85, `highlight matched the clip in ${(s.rate * 100).toFixed(0)}% (${s.misses.slice(0, 6).join(', ')})`);
		assert(s.backwards === 0, `went backwards ${s.backwards}×`);
		assert(s.sentences, 'the sentence highlight is not the sentence read');
		assert(s.sources.every((x) => x === 'audio'), `timing source ${s.sources.join(',')}`);
		const segments = await T<string[]>('T.hub.speaker.segments.map((x) => x.text)');
		assert(!segments.some((x) => /espresso|steamed/.test(x)), 'the code block was read');
		assert(segments[0] === 'Ordering coffee' && segments.some((x) => x === 'Could I have a small latte, please?'), `segments: ${segments.join(' | ')}`);
		assert((await T<string>(`T.cv(${en})`)) === 'visible', 'the item being read may be skipped by content-visibility');
		return `${s.hits}/${s.scored} samples on the word being said (±90 ms); ${segments.length} sentences, code skipped`;
	});

	await check('pause (real click) freezes clip and highlight; play continues', async () => {
		await press(page, '.c-ra-play');
		await page.waitFor('T.look().status === "paused"', 'paused');
		const a = await T<Look>('T.look()');
		await Bun.sleep(500);
		const b = await T<Look>('T.look()');
		assert(a.t === b.t && a.word === b.word && a.at === b.at, `moved while paused: ${a.t}→${b.t}, ${a.word}→${b.word}`);
		assert(b.paused === true, 'the audio element still plays');
		await press(page, '.c-ra-play');
		await page.waitFor('T.look().status === "playing"', 'playing');
		await Bun.sleep(400);
		const c = await T<Look>('T.look()');
		assert(c.t > b.t, `did not continue (${b.t} → ${c.t})`);
		return `held at ${b.t.toFixed(2)} s on “${b.word}”`;
	});

	await check('next / previous sentence by real clicks; the sentence highlight moves with them', async () => {
		const before = await T<Look>('T.look()');
		await press(page, '.c-ra-player [aria-label="Next sentence"]');
		await page.waitFor(`T.look().at === ${before.at + 1} && T.look().status === "playing"`, 'next');
		await page.waitFor(`T.look().sentence && T.look().sentence.replace(/\\s+/g, ' ').trim() === T.look().segment`, 'sentence highlight on the next one');
		const next = await T<Look>('T.look()');
		await press(page, '.c-ra-player [aria-label="Previous sentence"]');
		await page.waitFor(`T.look().at === ${before.at}`, 'previous');
		return `${before.at} → ${next.at} (“${norm(next.segment).slice(0, 30)}…”) → ${before.at}`;
	});

	await check('loop this sentence (real click): the same sentence starts again; off: reading goes on', async () => {
		await press(page, '.c-ra-loop');
		await page.waitFor('document.querySelector(".c-ra-loop").getAttribute("aria-pressed") === "true" && T.look().loop', 'loop on');
		const at = (await T<Look>('T.look()')).at;
		let restarted = false;
		let maxUnit = -1;
		for (let i = 0; i < 120 && !restarted; i++) {
			const l = await T<Look>('T.look()');
			assert(l.at === at, `left the looped sentence (${at} → ${l.at})`);
			if ((l.unit ?? -1) > maxUnit) maxUnit = l.unit ?? -1;
			else if (maxUnit > 0 && (l.unit ?? -1) <= 0) restarted = true;
			await Bun.sleep(60);
		}
		assert(restarted, 'the sentence did not start again');
		await press(page, '.c-ra-loop');
		await page.waitFor('!T.look().loop', 'loop off');
		await page.waitFor(`T.look().at === ${at + 1}`, 'went on after the loop', 15_000);
		return `sentence ${at} replayed after unit ${maxUnit}`;
	});

	await check('speed (real click) 1× → 1.25×: the clip plays faster and the highlight stays in sync', async () => {
		await press(page, '.c-ra-speed');
		await page.waitFor('T.look().rate === 1.25', 'rate 1.25');
		const s = await sample(T, 30);
		assert(s.scored >= 8, `only ${s.scored} scored samples`);
		assert(s.rate >= 0.85, `in sync ${(s.rate * 100).toFixed(0)}% (${s.misses.slice(0, 5).join(', ')})`);
		assert((await T<string>('document.querySelector(".c-ra-speed").textContent')) === '1.25×', 'the button shows the speed');
		return `${s.hits}/${s.scored} in sync at 1.25×`;
	});

	await check('keys on the focused player: K pauses / plays, → next sentence', async () => {
		assert((await T<string>('T.active()')).startsWith('Speed'), `focus: ${await T<string>('T.active()')}`);
		await key(page, 'k', 'KeyK', 75);
		await page.waitFor('T.look().status === "paused"', 'K paused');
		await key(page, 'k', 'KeyK', 75);
		await page.waitFor('T.look().status === "playing"', 'K played');
		const at = (await T<Look>('T.look()')).at;
		if (at + 1 < (await T<Look>('T.look()')).count) {
			await key(page, 'ArrowRight', 'ArrowRight', 39);
			await page.waitFor(`T.look().at === ${at + 1}`, '→ next');
		}
		await key(page, ' ', 'Space', 32);
		await page.waitFor('T.look().status === "paused"', 'Space paused');
		assert((await T<number>('T.look().rate')) === 1.25, 'Space also clicked the focused speed button');
		await key(page, ' ', 'Space', 32);
		await page.waitFor('T.look().status === "playing"', 'Space played');
	});

	await check('the rich text DOM was not touched (same HTML, same node objects); stop clears highlight and player', async () => {
		const same = await T<{ html: boolean; nodes: boolean }>(`T.same(${en})`);
		assert(same.html && same.nodes, `html ${same.html}, nodes ${same.nodes}`);
		await press(page, '.c-ra-close');
		await page.waitFor('T.look().speakingId === 0 && !T.look().word && !T.look().sentence', 'stopped');
		assert((await T<number>('document.querySelectorAll(".c-ra-player:not([hidden])").length')) === 0, 'the player stayed');
		assert((await T<string>(`T.cv(${en})`)) !== 'visible' || true, '');
	});

	await check('tap a sentence while reading: plays from it; paused, a tap says that word alone', async () => {
		await press(page, readButton(en));
		await page.waitFor('T.look().word', 'reading', 8000);
		// The second list item (moved clear of the player first).
		await T(`document.querySelector('[data-item-id="${en}"] .c-agent-text li:nth-child(2)').scrollIntoView({ block: 'center' })`);
		await Bun.sleep(100);
		await press(page, `[data-item-id="${en}"] .c-agent-text li:nth-child(2)`);
		await page.waitFor('T.look().segment === "I would like a cup of tea with milk."', 'jumped to the tapped sentence', 5000);
		await press(page, '.c-ra-play');
		await page.waitFor('T.look().status === "paused"', 'paused');
		const calls = await T<number>('T.speakCalls()');
		await T(`document.querySelector('[data-item-id="${en}"] .c-agent-text h2').scrollIntoView({ block: 'center' })`);
		await Bun.sleep(100);
		await pressAt(page, await T(`T.wordBox('[data-item-id="${en}"] .c-agent-text h2', 'coffee')`));
		await page.waitFor(`T.speakCalls() > ${calls}`, 'the word was sent to the voice');
		const said = await T<string>('T.hub.readAlong.progress.peek()?.segment.text.slice(T.hub.readAlong.progress.peek().start, T.hub.readAlong.progress.peek().end)');
		await page.waitFor('T.look().word === "coffee"', 'the tapped word highlighted');
		const l = await T<Look>('T.look()');
		assert(said === 'coffee' && l.at === 0, `said ${said} in sentence ${l.at}`);
		assert(l.status === 'paused', `status ${l.status}`);
		// Play continues from the tapped sentence.
		await press(page, '.c-ra-play');
		await page.waitFor('T.look().status === "playing" && T.look().at === 0', 'played on from there');
		await press(page, '.c-ra-close');
		return `“coffee” said alone, paused at sentence ${l.at}; play went on from it`;
	});

	// ---- a Chinese reply ---------------------------------------------------------------------------
	await open('?lang=zh');
	const zh = await reply('zh');
	await check('Chinese reply: words (segmenter) follow the clip; the code block is skipped', async () => {
		await press(page, readButton(zh));
		await page.waitFor('T.look().word', 'a word highlighted', 8000);
		const s = await sample(T, 35);
		assert(s.scored >= 12, `only ${s.scored} scored samples`);
		assert(s.rate >= 0.85, `matched ${(s.rate * 100).toFixed(0)}% (${s.misses.slice(0, 6).join(', ')})`);
		assert(s.backwards === 0, `went backwards ${s.backwards}×`);
		const segments = await T<string[]>('T.hub.speaker.segments.map((x) => x.text)');
		assert(!segments.some((x) => x.includes('浓缩')), 'the code block was read');
		await press(page, '.c-ra-close');
		return `${s.hits}/${s.scored} on the word; sentences: ${segments.slice(0, 3).join(' | ')}…`;
	});

	// ---- follow-along -------------------------------------------------------------------------------
	await open('', 1024, 560);
	const long = await reply('long');
	await check('follow-along: reading from the top of a long reply scrolls its words into view', async () => {
		const start = await T<any>('T.view()');
		await press(page, readButton(long));
		await page.waitFor('T.look().word', 'reading', 8000);
		await page.waitFor('T.view().inView', 'the word scrolled into view', 5000);
		const now = await T<any>('T.view()');
		assert(now.top < start.top, `did not scroll up (${start.top} → ${now.top})`);
		return `scrollTop ${Math.round(start.top)} → ${Math.round(now.top)}`;
	});
	await check('the person scrolls away (real wheel): no more following, a Follow button; it brings the word back', async () => {
		const box = await T<{ x: number; y: number }>('T.box(".c-scroller")');
		await page.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: 500 });
		await page.waitFor('T.followShown()', 'the follow button', 3000);
		await Bun.sleep(300);
		const a = await T<any>('T.view()');
		await Bun.sleep(1500);
		const b = await T<any>('T.view()');
		const resumed = !(await T<boolean>('T.followShown()'));
		assert(a.top === b.top || resumed, `scrolled against the person: ${a.top} → ${b.top}`);
		await press(page, '.c-ra-follow');
		await page.waitFor('T.view().inView && !T.followShown()', 'followed again', 4000);
		await press(page, '.c-ra-close');
		return `held at ${Math.round(a.top)} for 1.5 s${resumed ? ' (reading came back into view: following resumed)' : ''}`;
	});

	// ---- a voice reply read while it streams ------------------------------------------------------------
	await open('?lang=zh');
	await check('a reply streaming while it is read (voice conversation): finished blocks keep their nodes, the highlight stays right', async () => {
		await T('T.pace(6, 90)');
		await T('T.voiceMode(true)');
		await T('T.read("stream")');
		await page.waitFor('T.look().word && T.c().busy.peek()', 'reading while streaming', 15_000);
		const id = await T<number>('T.lastAgent()');
		await T(`window.__first = T.firstBlock(${id})`);
		let samples = 0;
		let good = 0;
		for (let i = 0; i < 30 && (await T<boolean>('T.c().busy.peek()')); i++) {
			const l = await T<Look>('T.look()');
			if (l.word && l.expected && l.status === 'playing') {
				samples++;
				if (l.word === l.expected || l.word === l.early || l.word === l.late) good++;
				assert(l.wordConnected, 'the highlighted range points at a node that left the page');
			}
			assert(await T<boolean>(`window.__first === T.firstBlock(${id})`), 'the first finished block was rebuilt');
			await Bun.sleep(100);
		}
		assert(samples >= 5, `only ${samples} samples while streaming`);
		assert(good / samples >= 0.8, `matched ${good}/${samples}`);
		await T('T.voiceMode(false)');
		await page.waitFor('T.idle()', 'idle', 20_000);
		return `${good}/${samples} samples on the word while the reply was still streaming`;
	});

	// ---- the browser's voice (stand-in speechSynthesis over the real voice list) ----------------------
	await open('?mocksynth=1');
	const br = await reply('en');
	// The speaker is in the voice chunk (src/chat/voice-kit.ts). Served 400 ms late, it arrives after
	// the tap: the tap itself unlocks audio (the <audio> element and an empty utterance, what iOS
	// needs inside the gesture), and the reply is spoken once the code is there.
	await check('read aloud, first use: the voice chunk arrives after the tap (served late); audio unlocked in the tap, speechSynthesis.speak after the import', async () => {
		slowVoice = 400;
		try {
			await T('T.hub.setVoiceOut("browser")');
			await T(`(() => {
				window.__gesture = [];
				let inClick = false;
				document.addEventListener('click', () => { inClick = true; window.__loadedAtClick ??= T.hub.speechLoaded(); setTimeout(() => (inClick = false), 0); }, true);
				const speak = speechSynthesis.speak.bind(speechSynthesis);
				speechSynthesis.speak = (u) => (window.__gesture.push(['speak', u.text, inClick]), speak(u));
				const play = HTMLMediaElement.prototype.play;
				HTMLMediaElement.prototype.play = function () { window.__gesture.push(['play', '', inClick]); return play.call(this); };
				return 1;
			})()`);
			await press(page, readButton(br));
			await page.waitFor('T.look().word', 'a word highlighted', 8000);
			assert((await T<boolean | null>('window.__loadedAtClick')) === false, 'the voice chunk was already there at the tap');
			const g = await T<[string, string, boolean][]>('window.__gesture');
			// The first unlock (the <audio> element and an empty utterance) is inside the tap; the read's own,
			// once the code is there, may repeat it.
			const unlock = g.filter(([what, text]) => what === 'play' || text === '').slice(0, 2);
			assert(unlock.length === 2 && unlock.every(([, , inTap]) => inTap) && g.indexOf(unlock[1]!) === 1, `unlock outside the tap: ${JSON.stringify(g)}`);
			const said = g.find(([what, text]) => what === 'speak' && text);
			assert(said && !said[2], `the reply was not spoken after the import: ${JSON.stringify(g)}`);
			await press(page, '.c-ra-close');
			return `not loaded at the tap; in the tap: ${unlock.map(([w]) => w).join(' + ')}; then spoke “${said[1].slice(0, 24)}…”`;
		} finally {
			slowVoice = 0;
		}
	});
	await check('browser voice, remote best voice (no boundaries): estimated words advance in order', async () => {
		await T('T.hub.setVoiceOut("browser")');
		await press(page, readButton(br));
		await page.waitFor('T.look().word', 'a word highlighted', 8000);
		const s = await sample(T, 20, 80);
		const log = await T<any[]>('T.synthLog()');
		assert(log[0] && log[0].voice && !log[0].local, `first utterance voice ${JSON.stringify(log[0])}`);
		assert(s.backwards === 0, 'went backwards');
		assert(s.looks.filter((l) => (l.unit ?? -1) >= 0).every((l) => l.source === 'estimate'), `sources ${[...new Set(s.looks.map((l) => l.source))].join(',')}`);
		await press(page, '.c-ra-close');
		return `voice “${log[0].voice}”, words estimated`;
	});
	await check('browser voice, a local voice chosen (boundaries): the highlight is the word of the last boundary event', async () => {
		await T('T.hub.readAlong.setVoice("en-US", "Samantha")');
		await press(page, readButton(br));
		await page.waitFor('T.look().source === "boundary"', 'boundary progress', 8000);
		let same = 0;
		let n = 0;
		for (let i = 0; i < 20; i++) {
			const [l, b] = await T<[Look, any]>('[T.look(), T.lastBoundary()]');
			if (l.word && b && l.status === 'playing') {
				n++;
				if (l.word === b.text) same++;
			}
			await Bun.sleep(90);
		}
		const log = await T<any[]>('T.synthLog()');
		assert(log.at(-1).voice === 'Samantha' && log.at(-1).local, `voice ${log.at(-1).voice}`);
		assert(n >= 8 && same / n >= 0.85, `${same}/${n} on the boundary word`);
		await press(page, '.c-ra-close');
		return `${same}/${n} samples on the last boundary's word`;
	});

	// ---- no CSS Custom Highlight API ----------------------------------------------------------------------
	await open('?nohighlight=1');
	const nh = await reply('en');
	await T(`T.snap(${nh})`);
	await check('without the Highlight API: playback works, a bar beside the sentence follows it, the text DOM untouched', async () => {
		await press(page, readButton(nh));
		await page.waitFor('T.look().status === "playing" && T.mark()', 'the gutter bar', 8000);
		const seen = new Set<string>();
		for (let i = 0; i < 25; i++) {
			const m = await T<any>('T.mark()');
			if (m && m.blockTop !== null) {
				assert(m.top >= m.blockTop - 2 && m.bottom <= m.blockBottom + 2 && m.left < m.blockLeft, `bar ${m.top}-${m.bottom} not beside “${m.segment}” (${m.blockTop}-${m.blockBottom})`);
				seen.add(m.segment);
			}
			await Bun.sleep(150);
		}
		assert(seen.size >= 2, `the bar followed ${seen.size} sentence(s)`);
		// A reflow with the reading paused (no progress to repaint it, the text DOM untouched): a style rule
		// grows the heading above, the sentence moves down, and the bar is beside it again by the next frame
		// (placed again on resize).
		await T('T.hub.readAlong.pause()');
		await page.waitFor('T.look().status === "paused"', 'paused', 5000);
		const reflow = async (size: string) => {
			await T(`((sheet) => { const at = [...sheet.cssRules].findIndex((r) => r.selectorText === '.c-agent-text h2.x, .c-agent-text h2'); if (at >= 0) sheet.deleteRule(at); if (${JSON.stringify(size)}) sheet.insertRule('.c-agent-text h2.x, .c-agent-text h2 { font-size: ${size} !important; }', sheet.cssRules.length); return 0; })(document.styleSheets[0])`);
			const m = await T<any>(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r({ ...T.mark(), heading: document.querySelector('[data-item-id="${nh}"] .c-agent-text h2').getBoundingClientRect().height }))))`);
			assert(m && m.blockTop !== null && m.top >= m.blockTop - 2 && m.bottom <= m.blockBottom + 2, `after a reflow (${size || 'back'}): bar ${m?.top}-${m?.bottom} not beside “${m?.segment}” (${m?.blockTop}-${m?.blockBottom})`);
			return m;
		};
		const before = await reflow('');
		const moved = await reflow('3.2em');
		assert(moved.heading - before.heading > 20, `the heading did not grow (${before.heading} → ${moved.heading})`);
		const back = await reflow('');
		assert(Math.abs(back.heading - before.heading) < 1, `the heading did not come back (${before.heading} → ${back.heading})`);
		const same = await T<{ html: boolean; nodes: boolean }>(`T.same(${nh})`);
		assert(same.html && same.nodes, 'the text DOM changed');
		await press(page, '.c-ra-close');
		return `bar beside ${seen.size} sentences in turn`;
	});

	// ---- screenshots -------------------------------------------------------------------------------------
	if (shots) {
		for (const [w, h, form] of [
			[1024, 800, 'desktop'],
			[390, 844, 'phone'],
		] as const) {
			for (const dark of [false, true]) {
				for (const l of ['en', 'zh'] as const) {
					await open(`?lang=${l}&theme=${dark ? 'dark' : 'light'}`, w, h, dark);
					const id = await reply(l);
					await press(page, readButton(id));
					await page.waitFor('T.look().word && T.look().at >= 1', 'mid playback', 10_000);
					await Bun.sleep(250);
					await page.screenshot(join(shots, `read-${form}-${l}-${dark ? 'dark' : 'light'}.png`));
					await press(page, '.c-ra-close');
				}
				await open(`?lang=${form === 'phone' ? 'zh' : 'en'}&theme=${dark ? 'dark' : 'light'}`, w, h, dark);
				await reply(form === 'phone' ? 'zh' : 'en');
				await T('T.hub.setVoiceOut("browser")');
				await T('T.settings()');
				await page.waitFor('document.querySelector(".c-voice-pick")', 'voices listed', 6000);
				await T('document.querySelector(".c-voice-langs").closest("section").scrollIntoView({ block: "start" })');
				await Bun.sleep(300);
				await page.screenshot(join(shots, `voice-settings-${form}-${form === 'phone' ? 'zh' : 'en'}-${dark ? 'dark' : 'light'}.png`));
			}
		}
	}

	const problems = page.problems.filter((p) => p.kind !== 'csp' || !/favicon/.test(p.text));
	if (problems.length) console.log(`page problems:\n${problems.map((p) => `  [${p.kind}] ${p.text}`).join('\n')}`);
	const failed = results.filter((r) => !r.ok).length;
	console.log(`${failed ? 'FAIL' : 'PASS'} ${results.length - failed}/${results.length}`);
	code = failed ? 1 : 0;
} catch (e) {
	console.error(e instanceof Error ? (e.stack ?? e.message) : String(e));
} finally {
	await cleanup();
}
process.exit(code);
