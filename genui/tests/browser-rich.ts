// Real-browser checks of rich content: Markdown → DOM (tables, task lists, links, images),
// math (KaTeX + fonts), highlighted code with Copy, hostile input, mermaid diagrams,
// inline chart / graph / genui blocks, streaming identity and cost, dispose, icons.
import { getComponent } from '../src/core/registry.ts';
import { disposeRich, loadMarkdown, markdownLoaded, renderRich } from '../src/rich/rich.ts';
import { assert, equal, mount, test, until } from './harness.ts';

const box = () => {
	const el = document.createElement('div');
	el.style.width = '720px';
	document.body.append(el);
	return el;
};
const noActiveMarkup = (el: Element) => {
	const bad = el.querySelector('script, iframe, object, embed, img:not(.g-rich-img), style:not(svg style), link, meta, form');
	assert(!bad, `active element ${bad?.outerHTML.slice(0, 200)}`);
	for (const node of el.querySelectorAll('*')) {
		for (const a of node.attributes) {
			assert(!/^on/i.test(a.name), `${node.localName} has ${a.name}`);
			if (/href|src/i.test(a.name)) assert(!/^\s*(javascript|data:text|vbscript)/i.test(a.value), `${node.localName} ${a.name}=${a.value}`);
		}
	}
};

// markdown-it is a chunk (the app preloads it beside its entry). Before it is there, text shows as
// plain paragraphs and is redrawn in place, in one step, when it comes; streaming meanwhile keeps
// the latest text. This runs first: the tests after it have markdown-it.
test('before markdown-it: plain paragraphs (text only), redrawn in place in one step when it comes', async () => {
	assert(!markdownLoaded(), 'markdown-it is not loaded yet on this page');
	const el = box();
	const text = '# Plan\n\nFirst **bold** and <b>tags</b>.\n\n- one\n- two';
	renderRich(el, text, { streaming: true });
	equal([...el.children].map((c) => [c.localName, c.textContent]), [['p', '# Plan'], ['p', 'First **bold** and <b>tags</b>.'], ['p', '- one\n- two']], 'plain paragraphs');
	assert(!el.querySelector('b, strong, h1'), 'no markup before markdown-it');
	// Still streaming: the newest text, still plain.
	renderRich(el, `${text}\n- three`, { streaming: true });
	equal(el.lastElementChild!.textContent, '- one\n- two\n- three', 'streamed while plain');
	const batches: number[] = [];
	const watch = new MutationObserver((records) => batches.push(records.length));
	watch.observe(el, { childList: true });
	await loadMarkdown();
	await new Promise((r) => setTimeout(r, 0));
	watch.disconnect();
	equal([el.querySelector('h1')?.textContent, el.querySelector('strong')?.textContent, el.querySelectorAll('li').length], ['Plan', 'bold', 3], 'upgraded with the latest text');
	assert(el.textContent!.includes('<b>tags</b>') && !el.querySelector('b'), 'HTML stays text');
	equal(batches.length, 1, 'one step (no frame shows a half-drawn message)');
	// Then: streaming goes on as usual, keeping finished blocks.
	const h1 = el.querySelector('h1');
	renderRich(el, `${text}\n- three\n\nDone.`);
	equal([el.querySelector('h1') === h1, el.lastElementChild!.textContent], [true, 'Done.'], 'incremental after the upgrade');
	disposeRich(el);
});

test('tables: header row, alignment, scroll region', () => {
	const el = box();
	renderRich(el, '| Name | Score | Note |\n|:---|---:|:---:|\n| Ada | 92 | **top** |\n| Bob | 7 | `x` |');
	const table = el.querySelector('.g-rich-table > table')!;
	assert(table, 'table in a scroll wrapper');
	equal([...table.querySelectorAll('thead th')].map((th) => [th.textContent, th.getAttribute('data-align'), th.getAttribute('scope')]), [['Name', 'left', 'col'], ['Score', 'right', 'col'], ['Note', 'center', 'col']], 'head');
	equal(table.querySelectorAll('tbody tr').length, 2, 'rows');
	assert(table.querySelector('tbody strong') && table.querySelector('tbody code.g-md-code'), 'inline markup in cells');
	equal([el.querySelector('.g-rich-table')!.getAttribute('role'), (el.querySelector('.g-rich-table') as HTMLElement).tabIndex], ['region', 0], 'keyboard-scrollable region');
	assert(getComputedStyle(el.querySelector('.g-rich-table')!).overflowX === 'auto', 'scrolls horizontally');
	el.remove();
});

test('task lists: disabled checkboxes, markers removed; nested and loose lists', () => {
	const el = box();
	renderRich(el, '- [ ] write tests\n- [x] ship it\n  - [x] nested\n- plain item\n\n1. [x] ordered task\n');
	const tasks = [...el.querySelectorAll('li.g-task')];
	const own = (li: Element) => [...li.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join('').trim();
	const boxOf = (li: Element) => li.querySelector(':scope > .g-task-box')!;
	equal(tasks.map((li) => [boxOf(li).getAttribute('role'), boxOf(li).getAttribute('aria-checked'), boxOf(li).getAttribute('aria-readonly'), !!boxOf(li).querySelector('svg'), own(li)]), [
		['checkbox', 'false', 'true', false, 'write tests'],
		['checkbox', 'true', 'true', true, 'ship it'],
		['checkbox', 'true', 'true', true, 'nested'],
		['checkbox', 'true', 'true', true, 'ordered task'],
	], 'tasks');
	assert(el.querySelector('ul.g-tasks') && el.querySelector('ol.g-tasks'), 'lists marked');
	equal(el.querySelectorAll('li:not(.g-task)').length, 1, 'plain item stays plain');
	renderRich(el, '1. a\n2. b\n\n3. c\n\n7) d');
	equal([...el.querySelectorAll('ol')].map((o) => o.start), [1, 7], 'list numbering');
	el.remove();
});

test('links: https external, refused schemes as text, local files open through the handler, images', async () => {
	const el = box();
	const opened: string[] = [];
	const clicked: string[] = [];
	const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
	renderRich(
		el,
		`[site](https://example.com/a) www.example.org [js](javascript:alert(1)) [http](http://example.com) <https://auto.example/x>\n\n[code](src/app.ts:12) [abs](/Users/ada/x.md) [win](C:\\work\\a.txt) [url](file:///tmp/a%20b.txt)\n\n![dot](${png}) ![far](https://blocked.example/x.png) ![local](/tmp/plot.png)`,
		{ allowedOrigins: ['https://example.com', 'https://auto.example'], onOpenFile: (p) => void opened.push(p), onImageClick: (src, alt) => void clicked.push(`${alt}:${src.slice(0, 10)}`) },
	);
	const links = [...el.querySelectorAll('a')];
	equal(links.map((a) => a.getAttribute('href')), ['https://example.com/a', 'https://auto.example/x'], 'external hrefs (no fuzzy www. links: "app.py" would be one)');
	assert(links.every((a) => a.target === '_blank' && a.rel === 'noopener noreferrer'), 'target + rel');
	assert(el.textContent!.includes('js') && el.textContent!.includes('http'), 'refused links keep their text');
	const files = [...el.querySelectorAll<HTMLButtonElement>('button.g-rich-file')];
	files.forEach((b) => b.click());
	equal(opened, ['src/app.ts:12', '/Users/ada/x.md', 'C:\\work\\a.txt', '/tmp/a b.txt', '/tmp/plot.png'], 'local files');
	const img = el.querySelector<HTMLImageElement>('img.g-rich-img')!;
	equal([img.getAttribute('src') === png, img.loading, img.alt, img.referrerPolicy], [true, 'lazy', 'dot', 'no-referrer'], 'image');
	(img.closest('button') as HTMLButtonElement).click();
	equal(clicked, ['dot:data:image'], 'image click');
	equal([el.querySelectorAll('img').length, el.querySelector('.g-rich-img-missing')?.textContent], [1, 'far'], 'off-allowlist image: alt text only');
	// without handlers (an app's own markdown): relative paths are same-origin links, Windows /
	// file:// paths plain text, images not buttons
	renderRich(el, '[doc](/docs/intro) [w](C:\\x.txt) [f](file:///x) ![dot](' + png + ')');
	equal([el.querySelector('a')?.getAttribute('href'), [...el.querySelectorAll('span.g-rich-file')].map((s) => s.textContent), !!el.querySelector('button')], ['/docs/intro', ['w', 'f'], false], 'no handler');
	el.remove();
});

test('hostile input stays inert: raw HTML, handlers, script URLs, fences that try to break out', async () => {
	const el = box();
	const w = window as unknown as Record<string, unknown>;
	const hostile = [
		'<script>window.__rich=1</script><img src=x onerror="window.__rich=1"><iframe src="javascript:window.__rich=1"></iframe>',
		'<style>body{display:none}</style> <a href="javascript:window.__rich=1">x</a> [x](javascript:window.__rich=1) [y](data:text/html;base64,PHNjcmlwdD4=)',
		'![x](javascript:window.__rich=1) ![y](https://x.com/a.png" onerror="window.__rich=1)',
		'```html\n</code></pre><img src=x onerror="window.__rich=1"><script>window.__rich=1</script>\n```',
		'```\n</code></pre><svg onload="window.__rich=1">\n```',
		'```chart\n{"title":"</script><img src=x onerror=window.__rich=1>","categories":["<b>a</b>"],"series":[{"data":[1]}]}\n```',
		'```genui\n{"type":"text","text":"<img src=x onerror=window.__rich=1>"}\n```',
		'```mermaid\nflowchart LR\n  A["<img src=x onerror=window.__rich=1>"] --> B[<script>window.__rich=1</script>]\n  click A "javascript:window.__rich=1"\n```',
		'$\\href{javascript:window.__rich=1}{x}$ $\\htmlClass{x}{y}$ $\\url{javascript:1}$',
	].join('\n\n');
	renderRich(el, hostile);
	await until(() => el.querySelector('code.hljs'), 'html highlighted', 8000);
	await until(() => el.querySelector('.g-rich-diagram[data-state="ready"], .g-rich-diagram[data-state="error"]'), 'diagram settled', 15000);
	await until(() => el.querySelector('.katex') || el.querySelector('.g-math'), 'math', 8000);
	noActiveMarkup(el);
	equal(el.querySelector('code.hljs')!.textContent, '</code></pre><img src=x onerror="window.__rich=1"><script>window.__rich=1</script>', 'code text intact');
	assert(el.textContent!.includes('<script>window.__rich=1</script>'), 'raw HTML shown as text');
	assert(!el.querySelector('.katex a'), 'KaTeX \\href is not a link (trust: false)');
	await new Promise((r) => setTimeout(r, 300));
	assert(!w.__rich, 'nothing executed');
	assert(getComputedStyle(document.body).display !== 'none', 'no style injected');
	el.remove();
});

test('code: highlighted lazily, label + Copy (Copied for 1.5 s), unknown language plain', async () => {
	const el = box();
	let copied = '';
	Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => void (copied = t) } });
	const src = 'const answer: number = 42; // the answer\nfunction f(x: string) {\n\treturn `${x}!`;\n}';
	renderRich(el, `\`\`\`ts\n${src}\n\`\`\`\n\n\`\`\`brainfuck\n+[-->+<]\n\`\`\`\n\nInline \`code\` here.`);
	const [ts, bf] = el.querySelectorAll<HTMLElement>('.g-rich-code');
	await until(() => ts.querySelector('code.hljs .hljs-keyword'), 'highlighted', 8000);
	equal([ts.querySelector('.g-rich-code-lang')!.textContent, ts.querySelector('code')!.textContent, bf.querySelector('.g-rich-code-lang')!.textContent, bf.querySelector('code')!.className], ['ts', src, 'brainfuck', 'g-rich-code-text'], 'labels, text, unknown language unhighlighted');
	assert([...ts.querySelectorAll('code span')].every((s) => /^(hljs-[a-z_-]+ ?)+$/.test(s.className)), 'only hljs-* spans');
	assert(getComputedStyle(ts.querySelector('.hljs-keyword')!).color !== getComputedStyle(ts.querySelector('code')!).color, 'keyword colored');
	assert(getComputedStyle(ts.querySelector('pre')!).overflowX === 'auto', 'scrolls horizontally');
	const button = ts.querySelector<HTMLButtonElement>('.g-rich-copy')!;
	button.click();
	await until(() => button.textContent === 'Copied', 'Copied feedback');
	equal(copied, src, 'copied the source');
	await until(() => button.textContent === 'Copy', 'reverts', 2500);
	assert(el.querySelector('p code.g-md-code')?.textContent === 'code', 'inline code');
	el.remove();
});

test('code: a diff is tinted line by line, without a highlighter; the words of a file header are not a removed line', async () => {
	const el = box();
	const diff = '--- a/cart.js\n+++ b/cart.js\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n';
	renderRich(el, `\`\`\`diff\n${diff}\`\`\``);
	const lines = [...el.querySelectorAll<HTMLElement>('.g-diff-line')];
	equal(lines.map((l) => l.dataset.diff ?? '').join(), 'meta,meta,meta,,del,add', 'kinds');
	equal(el.querySelector('code')!.textContent, diff.trimEnd(), 'the text as written');
	const tint = (i: number) => getComputedStyle(lines[i]!).backgroundColor;
	assert(new Set([tint(3), tint(4), tint(5)]).size === 3, 'removed, added and kept lines differ');
	assert(!el.querySelector('[class*="hljs-"]'), 'no word colors');
	el.remove();
});

test('math: KaTeX DOM (HTML + MathML), display and numbered, errors in place, fonts load', async () => {
	const el = box();
	renderRich(el, 'Euler: $e^{i\\pi} + 1 = 0$ and \\(a^2+b^2=c^2\\).\n\n$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$\n\n$$E = mc^2$$ (1)\n\nBroken: $\\frac{1}{$ ok. Price $5 stays.');
	await until(() => el.querySelectorAll('.katex').length >= 4, 'math typeset', 8000);
	equal(el.querySelectorAll('.g-math .katex .katex-mathml math').length, 2, 'inline formulas with MathML');
	assert(el.querySelector('.g-math-display .katex-display'), 'display formula');
	equal(el.querySelector('.g-math-eqno')?.textContent, '(1)', 'equation number');
	assert(el.querySelector('.g-math-error, .katex-error'), 'error shown in place');
	assert(el.textContent!.includes('Price $5 stays.'), 'prices are not math');
	await document.fonts.ready;
	await until(() => [...document.fonts].some((f) => f.family.replace(/"/g, '') === 'KaTeX_Main' && f.status === 'loaded'), 'KaTeX_Main font loaded', 8000);
	const ff = getComputedStyle(el.querySelector('.katex')!).fontFamily;
	assert(/KaTeX_Main/.test(ff), `KaTeX font family (${ff})`);
	el.remove();
});

test('mermaid: renders an SVG in our colors, invalid source falls back, enlarge, redraws on scheme change', async () => {
	const el = box();
	renderRich(el, '```mermaid\nflowchart LR\n  A[Start] --> B{Ok?}\n  B -->|yes| C[Done]\n```\n\n```mermaid\nsequenceDiagram\n  Alice->>Bob: Hi\n  Bob-->>Alice: Hello\n```\n\n```mermaid\nflowchart LR\n  A[ --> \n```');
	const [flow, seq, bad] = el.querySelectorAll<HTMLElement>('.g-rich-diagram');
	assert(flow.dataset.state === 'loading' && flow.querySelector('.g-rich-dots'), 'loading state');
	await until(() => flow.dataset.state === 'ready' && seq.dataset.state === 'ready', 'diagrams drawn', 20000);
	await until(() => bad.dataset.state === 'error', 'invalid diagram fails', 20000);
	const svg = flow.querySelector('.g-rich-diagram-body > svg')!;
	assert(svg.querySelector('.node') && svg.getAttribute('aria-label'), 'flowchart nodes + accessible name');
	equal([bad.querySelector('pre')!.textContent, bad.querySelector('.g-rich-diagram-problem')!.textContent!.startsWith('This diagram could not be drawn.')], ['flowchart LR\n  A[ --> ', true], 'fallback shows source + reason');
	assert(!document.querySelector('body > [id^="dg-mmd"], body > svg[id^="g-mmd"]'), 'no mermaid scratch left in body');
	noActiveMarkup(el);
	// enlarge
	flow.querySelector<HTMLButtonElement>('.g-rich-icon-button')!.click();
	const dialog = await until(() => document.querySelector<HTMLDialogElement>('dialog.g-rich-lightbox[open]'), 'lightbox');
	assert(dialog.querySelector('svg'), 'svg in the lightbox');
	dialog.querySelector<HTMLButtonElement>('.g-close')!.click();
	await until(() => !document.querySelector('dialog.g-rich-lightbox'), 'lightbox removed');
	// scheme change → redraw with other colors
	const diagramSvg = () => flow.querySelector('.g-rich-diagram-body > svg')!;
	const before = diagramSvg();
	const shape = (s: Element) => s.querySelector('.node rect, .node polygon, .node path, .node circle');
	assert(shape(before), `node shape in ${before.outerHTML.replace(/<style>.*?<\/style>/s, '').slice(0, 600)}`);
	const fillOf = (s: Element) => getComputedStyle(shape(s)!).fill;
	const lightFill = fillOf(before);
	document.documentElement.dataset.theme = 'dark';
	await until(() => diagramSvg() !== before, 'redrawn after scheme change', 20000);
	assert(fillOf(diagramSvg()) !== lightFill, 'dark colors');
	document.documentElement.dataset.theme = 'light';
	await until(() => fillOf(diagramSvg()) === lightFill, 'back to light (cached)', 20000);
	disposeRich(el);
	el.remove();
});

test('chart / graph / genui blocks mount; invalid JSON says so; an invalid optional value still renders; unclosed blocks wait calmly', async () => {
	const el = box();
	const sent: string[] = [];
	const transport = { start() {}, stop() {}, cancel() {}, send: (e: { name: string }) => (sent.push(e.name), true) };
	const graph = getComponent('graph') ? '```graph\n{"functions":[{"fn":"x^2"}]}\n```' : '';
	renderRich(
		el,
		`\`\`\`chart\n{"type":"bar","title":"Sales","categories":["a","b"],"series":[{"name":"s","data":[1,2]}]}\n\`\`\`\n\n${graph}\n\n\`\`\`genui\n{"type":"column","children":[{"id":"t","type":"text","text":{"if":{"bind":"on"},"then":"on","else":"off"}},{"id":"b","type":"button","text":"Toggle","action":{"type":"toggle","path":"on"}},{"id":"d","type":"button","text":"Ask","action":{"type":"dispatch","name":"ask"}}]}\n\`\`\`\n\n\`\`\`chart\n{"kind": "bar",\n\`\`\`\n\n\`\`\`chart\n{"kind":"nope","data":[]}\n\`\`\``,
		{ runtime: { transport } },
	);
	const chart = el.querySelector('.g-rich-embed[data-kind="chart"]')!;
	assert(chart?.querySelector('[data-id="chart"]'), 'chart node mounted');
	equal(chart.querySelector('[data-id="chart"]')!.getAttribute('data-kind') ?? 'bar', 'bar', 'type → kind');
	if (graph) assert(el.querySelector('.g-rich-embed[data-kind="graph"] [data-id="graph"]'), 'graph node mounted');
	else console.warn('SKIPPED: graph component not registered');
	const ui = el.querySelector('.g-rich-embed[data-kind="genui"]')!;
	equal(ui.querySelector('[data-id="t"]')!.textContent, 'off', 'genui rendered');
	ui.querySelector<HTMLButtonElement>('[data-id="b"]')!.click();
	await until(() => ui.querySelector('[data-id="t"]')!.textContent === 'on', 'local action works');
	ui.querySelector<HTMLButtonElement>('[data-id="d"]')!.click();
	await until(() => sent.includes('ask'), 'dispatch reaches the transport');
	const errors = [...el.querySelectorAll('.g-rich-pending[data-state="error"]')];
	equal(errors.map((e) => e.firstChild!.textContent), ['This chart could not be read.'], 'only the broken JSON is unreadable');
	// {"kind":"nope"}: the bad optional value is dropped with a warning and the chart draws, without alarm.
	const charts = [...el.querySelectorAll('.g-rich-embed[data-kind="chart"]')];
	equal(charts.length, 2, 'both readable charts mounted');
	const lenient = charts[1]!;
	assert(lenient.querySelector('[data-id="chart"]'), 'the chart with an invalid optional value renders');
	assert(!lenient.querySelector('.g-rich-pending, [data-state="error"], [role="alert"]') && !lenient.textContent!.includes('could not'), 'nothing alarming in it');
	// streaming: an unclosed rich block is a calm placeholder
	const s = box();
	renderRich(s, 'Here:\n\n```chart\n{"kind":"bar","data":[{"label":"a",', { streaming: true });
	const p = s.querySelector('.g-rich-pending[data-state="pending"]')!;
	equal([p.textContent, !!p.querySelector('.g-rich-dots')], ['Drawing the chart…', true], 'placeholder');
	renderRich(s, 'Here:\n\n```mermaid\nflowchart LR\n  A --> B', { streaming: true });
	equal(s.querySelector('.g-rich-pending')!.textContent, 'Drawing the diagram…', 'diagram placeholder');
	disposeRich(el);
	assert(!ui.querySelector('[data-id="t"]'), 'dispose destroyed the inline runtime');
	el.remove();
	s.remove();
});

test('streaming: earlier blocks keep their element identity; open code grows in place', async () => {
	const el = box();
	const parts = [
		'# Title\n\nFirst paragraph.\n\n',
		'```chart\n{"kind":"bar","data":[{"label":"a","value":1}]}\n```\n\n',
		'```ts\nconst a = 1;\n',
		'const b = 2;\n```\n\n',
		'- one\n- two\n\nLast para',
		'graph, still growing.',
	];
	let text = '';
	const snapshot = () => [...el.children];
	text += parts[0];
	renderRich(el, text, { streaming: true });
	const [h1, p1] = snapshot();
	text += parts[1];
	renderRich(el, text, { streaming: true });
	const chart = el.querySelector('.g-rich-embed')!;
	assert(chart, 'chart mounted');
	text += parts[2];
	renderRich(el, text, { streaming: true });
	const code = el.querySelector('.g-rich-code')!;
	const codeText = code.querySelector('code')!;
	equal(codeText.textContent, 'const a = 1;', 'open fence shown as code');
	text += parts[3];
	renderRich(el, text, { streaming: true });
	assert(el.querySelector('.g-rich-code') === code && code.querySelector('code') === codeText, 'code block grew in place');
	await until(() => codeText.classList.contains('hljs'), 'highlighted once closed', 8000);
	text += parts[4];
	renderRich(el, text, { streaming: true });
	const list = el.querySelector('ul')!;
	text += parts[5];
	renderRich(el, text, { streaming: true });
	renderRich(el, text); // stream done
	const [h1b, p1b] = snapshot();
	assert(h1b === h1 && p1b === p1 && el.querySelector('.g-rich-embed') === chart && el.querySelector('.g-rich-code') === code && el.querySelector('ul') === list, 'same elements');
	equal(el.lastElementChild!.textContent, 'Last paragraph, still growing.', 'tail re-rendered');
	disposeRich(el);
	el.remove();
});

test('streaming a 200 KB message: appending 20 bytes touches only the last block, quickly', () => {
	const el = box();
	const para = (i: number) => `Paragraph ${i} with **bold**, \`code\` and a [link](https://example.com/${i}). ${'Lorem ipsum dolor sit amet. '.repeat(6)}\n\n`;
	let text = '';
	for (let i = 0; text.length < 200_000; i++) text += para(i) + (i % 25 === 0 ? '```js\nlet x = ' + i + ';\n```\n\n' : '');
	text += 'The final paragraph';
	let t0 = performance.now();
	renderRich(el, text, { streaming: true });
	const first = performance.now() - t0;
	const count = el.children.length;
	const firstChild = el.firstElementChild;
	const records: MutationRecord[] = [];
	const mo = new MutationObserver((r) => records.push(...r));
	mo.observe(el, { childList: true, subtree: true, characterData: true, attributes: true });
	t0 = performance.now();
	renderRich(el, text + ' grows by twenty bb', { streaming: true });
	const append = performance.now() - t0;
	records.push(...mo.takeRecords());
	mo.disconnect();
	const touched = new Set(records.flatMap((r) => [...r.addedNodes, ...r.removedNodes]));
	equal([el.children.length, el.firstElementChild === firstChild, touched.size], [count, true, 2], 'one block replaced');
	assert(append < Math.max(8, first / 10), `append took ${append.toFixed(1)} ms vs first render ${first.toFixed(1)} ms`);
	(window as unknown as { richTiming: string }).richTiming = `200 KB: first render ${first.toFixed(1)} ms, +20 bytes ${append.toFixed(2)} ms, ${count} blocks`;
	disposeRich(el);
	el.remove();
});

test('over the cap: truncated with a visible note', () => {
	const el = box();
	renderRich(el, 'x'.repeat(1_000_050));
	assert(el.querySelector('.g-rich-note')?.textContent?.includes('too long'), 'note');
	equal(el.firstElementChild!.textContent!.length, 1_000_000, 'cut at 1 MB');
	el.remove();
});

test('components: markdown (rich), code with language, diagram, icon, icon props', async () => {
	const t = mount({
		version: 1,
		id: 'c',
		revision: 1,
		root: {
			id: 'root',
			type: 'column',
			children: [
				{ id: 'md', type: 'markdown', text: '## Hi\n\n- [x] done\n\n$x^2$' },
				{ id: 'code', type: 'code', language: 'python', label: 'main.py', text: 'def f():\n    return 1' },
				{ id: 'dg', type: 'diagram', source: 'flowchart TD\n  A --> B', caption: 'A to B' },
				{ id: 'ic', type: 'icon', name: 'house', size: 'lg', tone: 'primary', label: 'Home' },
				{ id: 'ic2', type: 'icon', name: 'rocket' },
				{ id: 'btn', type: 'button', text: 'Settings', icon: 'settings', iconOnly: true, variant: 'ghost' },
				{ id: 'btn2', type: 'button', text: 'Save', icon: 'save' },
				{ id: 'al', type: 'alert', tone: 'success', title: 'Shipped', icon: 'rocket' },
				{ id: 'bd', type: 'badge', text: 'New', icon: 'sparkles', tone: 'primary' },
				{ id: 'st', type: 'statistic', label: 'Users', value: '1,284', icon: 'users' },
				{ id: 'li', type: 'list', items: [{ title: 'Inbox', icon: 'inbox' }, { title: 'No icon', icon: 'not-an-icon' }] },
			],
		},
	});
	assert(t.$('md').classList.contains('g-rich') && t.$('md').querySelector('h2') && t.$('md').querySelector('li.g-task'), 'markdown via renderRich');
	await until(() => t.$('code').querySelector('code.hljs .hljs-keyword'), 'code highlighted', 8000);
	equal(t.$('code').querySelector('.g-rich-code-lang')!.textContent, 'main.py', 'label shown');
	await until(() => t.$('dg').querySelector('.g-rich-diagram[data-state="ready"] svg'), 'diagram drawn', 20000);
	equal(t.$('dg').querySelector('.g-rich-diagram-caption')!.textContent, 'A to B', 'caption');
	const ic = t.$('ic');
	equal([ic.getAttribute('role'), ic.getAttribute('aria-label'), ic.dataset.size, ic.dataset.tone, !!ic.querySelector('svg.g-icon-house path'), getComputedStyle(ic.querySelector('svg')!).width], ['img', 'Home', 'lg', 'primary', true, '28px'], 'labelled icon');
	equal([t.$('ic2').getAttribute('role'), t.$('ic2').querySelector('svg')!.getAttribute('aria-hidden')], [null, 'true'], 'decorative icon');
	const btn = t.$('btn');
	equal([btn.getAttribute('aria-label'), btn.title, btn.textContent, !!btn.querySelector('svg.g-icon-settings'), btn.hasAttribute('data-icon-only')], ['Settings', 'Settings', '', true, true], 'icon-only button');
	equal([t.$('btn2').textContent, !!t.$('btn2').querySelector('svg.g-icon-save'), t.$('btn2').hasAttribute('aria-label')], ['Save', true, false], 'button with icon');
	assert(t.$('al').querySelector('.g-alert-icon[data-icon] svg.g-icon-rocket'), 'alert icon');
	equal([t.$('bd').textContent, !!t.$('bd').querySelector('svg.g-icon-sparkles')], ['New', true], 'badge icon');
	equal([t.$('st').querySelector('.g-stat-label')!.textContent, !!t.$('st').querySelector('.g-stat-label svg.g-icon-users')], ['Users', true], 'statistic icon');
	equal([...t.$('li').querySelectorAll('li')].map((li) => !!li.querySelector('.g-list-icon svg')), [true, false], 'list item icons (unknown names ignored)');
	assert(t.runtime.host.applyDocument({ version: 1, id: 'x', revision: 1, root: { id: 'i', type: 'icon', name: 'nope' } }).ok === false, 'unknown icon name rejected');
	t.done();
});
