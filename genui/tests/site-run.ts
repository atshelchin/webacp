// The example landing pages in headless Chrome, served with the site's real CSP: someone uses
// each hero card from start to end, with wrong answers too, in both languages, on a desktop and on
// a phone. No page may log an error, break the CSP or scroll sideways.
//   bun tests/site-run.ts          the checks
//   bun tests/site-run.ts --og     also redraws examples/*/og.<lang>.png from the pages themselves
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderSite } from '../site/render.ts';
import { contentSecurityPolicy, withCsp } from '../src/app/csp.ts';
import { type Page, launchChrome } from './cdp.ts';

const EXAMPLES = join(import.meta.dir, '..', 'examples');
const APPS = ['readback', 'language', 'memory', 'marketing'] as const;
type App = (typeof APPS)[number];
const LANGS = ['en', 'zh'] as const;
const work = mkdtempSync(join(tmpdir(), 'genui-site-run-'));
const og = process.argv.includes('--og');
const PORT = 48700 + Math.floor(Math.random() * 90);

const sites = new Map(await Promise.all(APPS.map(async (a) => [a, new Map((await renderSite(join(EXAMPLES, a), { origin: 'https://example.com' })).map((f) => [f.path, f]))] as const)));
/** One server per app: every URL of a site is root-relative. */
const serve = (app: App) =>
	Bun.serve({
		port: 0,
		hostname: '127.0.0.1',
		fetch(req) {
			const path = new URL(req.url).pathname.slice(1).replace(/(^|\/)$/, '$1index.html');
			const f = sites.get(app)!.get(path);
			if (!f) return new Response('Not found', { status: 404 });
			const html = path.endsWith('.html');
			return new Response(html ? withCsp(f.body as string, contentSecurityPolicy('site')) : (f.body as string), { headers: { 'content-type': f.type ?? Bun.file(path).type } });
		},
	});

/** What someone does with a card: labels to press, and words that must then be on it (`-` before: must not). */
type Step = [press: string, ...see: string[]];
const PLAYS: Record<App, Record<(typeof LANGS)[number], Step[]>> = {
	readback: {
		en: [
			['€20'], ['Check', 'coupon.min is gone'], ['€0', '-coupon.min is gone'], ['Check', '20 − 10 is 10'], ['€10'], ['Check', 'The minimum is gone', '-20 − 10 is 10'],
			['One more question', 'Which of these would have failed?', '-What do they pay now?'], ['€60 with the coupon costs €50'], ['Check', 'before and after'], ['€20 without a coupon costs €20'], ['Check', 'nothing changed'], ['€20 with the coupon costs €20'], ['Check', 'Nobody had written it', '-nothing changed'],
			['Start again', 'What do they pay now?', '-The minimum is gone'],
		],
		zh: [['20 元'], ['检查', '已经没了'], ['10 元'], ['检查', '满减门槛没了'], ['再来一题', '本来会失败'], ['20 元用券，付 20 元'], ['检查', '可惜没人写'], ['重新开始', '现在要付多少']],
	},
	language: {
		en: [
			['will'], ['eine'], ['Check', '“Ich hätte gern” is “I’d like”'],
			['hätte', '-“Ich hätte gern” is'], ['Check', 'Kaffee is masculine'],
			['einen'], ['Check', 'That is what people say'],
			['Hear the question', 'Zum Mitnehmen'], ['Cash, or card?', 'mitnehmen'], ['To take away, or to drink here?', 'You just ordered', '-Look at the verbs'], ['Start again', 'Fill the two gaps', '-That is what people say'],
		],
		zh: [
			['Give me'], ['one cup coffee'], ['检查', '很熟的人'],
			['Can I get'], ['检查', '不用说出来'],
			['a coffee'], ['检查', '就是这么说'],
			['听店员问什么', 'room for milk'], ['要不要去里面的房间坐？', '不是“房间”'], ['要不要给牛奶留点位置？', '你刚用英语点了'], ['再来一遍', '把两个空补上'],
		],
	},
	memory: {
		en: [
			['I walked it. Hide the list', 'What is stuck in the front door?', '-squeeze past'],
			['Lemons', 'What pours out?'], ['Rice'], ['Eggs'], ['Soap', 'Written with what?'], ['Toothpaste'], ['Batteries', '5 of 6', 'make the picture stranger'],
			['Walk it again', 'squeeze past'], ['I walked it. Hide the list'], ['Lemons'], ['Rice'], ['Eggs'], ['Candles'], ['Toothpaste'], ['Batteries', '6 of 6', 'That is a memory palace'],
		],
		zh: [['走完了，藏起清单', '大门上卡着什么'], ['橙子'], ['白糖'], ['黄油'], ['肥皂'], ['牙膏'], ['电池', '2 / 6', '再走一遍，慢一点'], ['再走一遍', '玄关']],
	},
	marketing: {
		en: [
			['The smart invoicing platform for modern businesses'], ['Read the critique', 'any product could say this'],
			['Get paid in 9 days, not 31', '-any product could say this'], ['Read the critique', 'three weeks sooner', 'Freelancers get paid in 9 days'],
			['Invoicing, reimagined'], ['Read the critique', 'Nobody in particular'], ['Invoices from your phone for €9 a month'], ['Read the critique', 'A device and a price'],
		],
		zh: [['重新定义开票'], ['看点评', '没有具体对谁说'], ['9 天收到钱，不用等 31 天', '-没有具体对谁说'], ['看点评', '早到三个星期']],
	},
};

const failures: string[] = [];
let checks = 0;
const check = (ok: unknown, what: string) => {
	checks++;
	if (!ok) failures.push(what), console.error(`  FAIL ${what}`);
};
const size = (page: Page, width: number, height: number, mobile: boolean) => page.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
const shown = (page: Page) => page.eval<string>(`document.querySelector('.play-stage').innerText`);
/** Presses the visible button or option with this text, once it can be pressed; false when it never can. */
const press = (page: Page, label: string) =>
	page.waitFor<boolean>(`(() => {
		const el = [...document.querySelectorAll('.play-stage button, .play-stage label, .play-stage summary')].find((e) => e.offsetParent && e.textContent.trim() === ${JSON.stringify(label)});
		if (!el || el.disabled) return false;
		el.scrollIntoView({ block: 'nearest', behavior: 'instant' });
		el.click();
		return true;
	})()`, label, 1500).catch(() => false);

/** Stops at the first step that fails: the ones after it would only repeat it. */
async function play(page: Page, name: string, steps: Step[]): Promise<void> {
	for (const [label, ...see] of steps) {
		const pressed = await press(page, label);
		check(pressed, `${name}: "${label}" can be pressed`);
		if (!pressed) return;
		for (const s of see) {
			const gone = s.startsWith('-');
			const words = gone ? s.slice(1) : s;
			const ok = await page.waitFor(`document.querySelector('.play-stage').innerText.includes(${JSON.stringify(words)}) === ${!gone}`, words, 1500).catch(() => false);
			check(ok, `${name}: after "${label}", "${words}" is ${gone ? 'gone' : 'shown'} (the card says: ${ok ? '' : (await shown(page)).replace(/\s+/g, ' ').slice(0, 200)})`);
			if (!ok) return;
		}
	}
}

/** Each app in a Chrome of its own: a tab in the background draws no frames. */
async function run(app: App): Promise<void> {
	const server = serve(app);
	const chrome = await launchChrome(PORT + APPS.indexOf(app), work, ['--mute-audio']);
	try {
		const page = await chrome.page();
		for (const lang of LANGS) {
			const url = `http://127.0.0.1:${server.port}/${lang === 'en' ? '' : 'zh/'}`;
			for (const [device, w, h] of [['desktop', 1280, 860], ['phone', 360, 740]] as const) {
				const name = `${app}/${lang}/${device}`;
				page.problems = [];
				await size(page, w, h, device === 'phone');
				await page.goto(url);
				await page.waitFor(`document.querySelector('.play').dataset.live !== undefined`, `${name}: the card runs`).then(() => check(true, ''), (e) => check(false, String(e)));
				await play(page, name, PLAYS[app][lang]);
				check((await page.eval<number>('document.documentElement.scrollWidth - innerWidth')) <= 0, `${name}: nothing scrolls sideways`);
				if (app === 'memory' && device === 'phone') {
					// The long list gives way to a short question: it must be on the screen, not above it.
					await page.goto(url);
					await page.waitFor(`document.querySelector('.play').dataset.live !== undefined`, 'live');
					await page.eval(`[...document.querySelectorAll('.play-stage button')].find((e) => e.offsetParent).scrollIntoView({ block: 'end', behavior: 'instant' })`);
					await press(page, PLAYS.memory[lang][0]![0]);
					const seen = await page.waitFor(`(() => { const r = document.querySelector('.play-card').getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight })()`, 'the question', 2500).catch(() => false);
					check(seen, `${name}: the first question is on the screen`);
				}
				check(!page.problems.length, `${name}: no errors (${page.problems.map((p) => p.text).join('; ')})`);
			}
			if (og) await preview(page, app, lang, url);
		}
	} finally {
		await chrome.close();
		server.stop(true);
	}
}

/** The social preview: the page's own words and card, a few steps in, without the page's chrome. */
const OG_STEPS: Record<App, number> = { language: 3, memory: 1, marketing: 0 };
async function preview(page: Page, app: App, lang: (typeof LANGS)[number], url: string): Promise<void> {
	await size(page, 1200, 630, false);
	await page.goto(url);
	await page.waitFor(`document.querySelector('.play').dataset.live !== undefined`, 'live');
	for (const [label] of PLAYS[app][lang].slice(0, OG_STEPS[app])) await press(page, label);
	await page.eval(`(() => {
		const css = new CSSStyleSheet();
		css.replaceSync('.site-header, .hero-start, .play-note, .section, .site-footer, .skip-link { display: none !important } .hero { display: flex; align-items: center; min-height: 630px; padding: 0 } .hero-layout[data-play] { align-items: center; grid-template: auto / minmax(0, 1fr) minmax(0, 28rem) } [data-play] .play { grid-area: 1 / 2 } .og-brand { color: var(--color-foreground); display: flex; align-items: center; gap: 14px; margin-bottom: 30px; font-size: 24px; font-weight: 650 } .og-brand img { width: 44px; height: 44px; border-radius: 10px }');
		document.adoptedStyleSheets = [css];
		const brand = document.querySelector('.site-header .brand').cloneNode(true);
		brand.className = 'og-brand';
		brand.removeAttribute('href');
		document.querySelector('.hero-copy').prepend(brand);
		document.activeElement?.blur();
	})()`);
	await Bun.sleep(300);
	const r = await page.send('Page.captureScreenshot', { format: 'png' });
	await Bun.write(join(EXAMPLES, app, `og.${lang}.png`), Buffer.from(r.data, 'base64'));
}

try {
	await Promise.all(APPS.map((a) => run(a).catch((e) => check(false, `${a}: ${(e as Error).message}`))));
} finally {
	rmSync(work, { recursive: true, force: true });
}
console.log(`landing pages: ${checks - failures.length}/${checks} checks passed`);
process.exit(failures.length ? 1 : 0);
