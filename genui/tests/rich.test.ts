// Pure parts of the rich package: block splitting (incl. streaming re-parse), link and
// file-path classification, fences, math detection, the highlight.js output reader,
// inline-block documents and the agent guide.
import { describe, expect, test } from 'bun:test';
import katex from 'katex';
import MarkdownIt from 'markdown-it';
import texmath from 'markdown-it-texmath';
import { validateDocument } from '../src/core/protocol.ts';
import { describeComponents, getComponent } from '../src/core/registry.ts';
import { getGuide } from '../src/core/guides.ts';
import '../src/rich/rich.ts';
import { embedDocument } from '../src/rich/embed.ts';
import { CHART_EXAMPLE, GENUI_EXAMPLE, GRAPH_EXAMPLE } from '../src/rich/guide.ts';
import { languageOf, parseHljs } from '../src/rich/highlight.ts';
import { type ParsedBlock, classifyHref, commonPrefix, createMarkdown, fenceClosed, fenceLang, isLocalPath, mayHaveMath, parseBlocks, reparseFrom, taskMarker } from '../src/rich/markdown.ts';
import { cleanCss } from '../src/rich/mermaid.ts';

const md = createMarkdown(MarkdownIt);
const mdMath = createMarkdown(MarkdownIt, { texmath: texmath as never, katex });
const blocks = (src: string, m = md) => parseBlocks(m, src, 0, {}).blocks;
const kinds = (src: string, m = md) => blocks(src, m).map((b) => b.tokens[0].type);

describe('links', () => {
	test('external links: https only, allowlist enforced, fuzzy www links upgraded', () => {
		expect(classifyHref('https://example.com/a?b#c')).toEqual({ kind: 'external', url: 'https://example.com/a?b#c' });
		expect(classifyHref('http://example.com')).toBeNull();
		expect(classifyHref('http://www.example.com', undefined, true)).toEqual({ kind: 'external', url: 'https://www.example.com/' });
		expect(classifyHref('https://evil.example/x', ['https://ok.example'])).toBeNull();
		expect(classifyHref('https://ok.example/x', ['https://ok.example'])?.kind).toBe('external');
		for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', '//evil.com/x', 'mailto:a@b.c', 'https://user:pw@x.com', 'https://x.com/a b', '#top', '?q=1', ''])
			expect(classifyHref(bad)).toBeNull();
	});

	test('local files: absolute POSIX, Windows, ~, file:// and relative paths', () => {
		expect(classifyHref('/Users/ada/notes.md')).toEqual({ kind: 'file', path: '/Users/ada/notes.md' });
		expect(classifyHref('C:\\work\\app.ts')).toEqual({ kind: 'file', path: 'C:\\work\\app.ts' });
		expect(classifyHref('D:/x.txt')).toEqual({ kind: 'file', path: 'D:/x.txt' });
		expect(classifyHref('~/x.txt')).toEqual({ kind: 'file', path: '~/x.txt' });
		expect(classifyHref('file:///tmp/a%20b.txt')).toEqual({ kind: 'file', path: '/tmp/a b.txt' });
		expect(classifyHref('file:///C:/a.txt')).toEqual({ kind: 'file', path: 'C:/a.txt' });
		expect(classifyHref('src/app.ts:12')).toEqual({ kind: 'file', path: 'src/app.ts:12' });
		// without a file handler (an app's own markdown), relative paths are same-origin links
		expect([classifyHref('/docs/intro', undefined, false, false), classifyHref('C:\\x', undefined, false, false), classifyHref('file:///x', undefined, false, false)]).toEqual([
			{ kind: 'external', url: '/docs/intro' },
			{ kind: 'file', path: 'C:\\x' },
			{ kind: 'file', path: '/x' },
		]);
		expect(classifyHref('file:///%E0%A4%A')).toBeNull(); // bad escape
		expect(classifyHref('file:///a%0Ab')).toBeNull(); // control character
		expect([isLocalPath('//host/x'), isLocalPath('https://x.com'), isLocalPath('#a'), isLocalPath('./a.md')]).toEqual([false, false, false, true]);
	});

	test('markdown-it keeps local paths raw and still refuses script URLs', () => {
		const hrefs = (src: string) =>
			md
				.parseInline(src, {})[0]
				.children!.filter((t) => t.type === 'link_open')
				.map((t) => t.attrGet('href'));
		expect(hrefs('[a](C:\\work\\app.ts) [b](/Users/a%20b/x.md) [c](src/app.ts:12) [d](file:///tmp/x.md)')).toEqual(['C:\\work\\app.ts', '/Users/a%20b/x.md', 'src/app.ts:12', 'file:///tmp/x.md']);
		expect(hrefs('[x](javascript:alert(1)) [y](data:text/html,1) [z](vbscript:1)')).toEqual([]);
	});
});

describe('blocks', () => {
	test('top-level blocks with source ranges', () => {
		const src = '# Title\n\nPara one\nstill one\n\n- a\n- b\n\n```ts\nconst x = 1;\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n';
		const b = blocks(src);
		expect(b.map((x) => x.tokens[0].type)).toEqual(['heading_open', 'paragraph_open', 'bullet_list_open', 'fence', 'table_open']);
		expect(b.map((x) => x.source.trimEnd())).toEqual(['# Title', 'Para one\nstill one', '- a\n- b', '```ts\nconst x = 1;\n```', '| a | b |\n|---|---|\n| 1 | 2 |']);
		expect(b.every((x) => x.tokens.at(-1)!.level === 0)).toBe(true);
	});

	test('a longer or different fence keeps ``` chart text inside as code', () => {
		const b = blocks('````md\n```chart\n{"x":1}\n```\n````\n\n~~~\n```mermaid\n~~~\n');
		expect(b.map((x) => [x.tokens[0].type, fenceLang(x.tokens[0].info), x.tokens[0].content])).toEqual([
			['fence', 'md', '```chart\n{"x":1}\n```\n'],
			['fence', '', '```mermaid\n'],
		]);
	});

	test('fence closure: open while streaming, closed by same char and ≥ length', () => {
		const closed = (src: string) => {
			const { blocks: b, lines } = parseBlocks(md, src, 0, {});
			return fenceClosed(b[0].tokens.find((t) => t.type === 'fence')!, lines);
		};
		expect([closed('```chart\n{"a":'), closed('```chart\n{}\n```'), closed('````\nx\n```'), closed('````\nx\n`````'), closed('~~~\nx\n```'), closed('```'), closed('> ```js\n> x\n> ```')]).toEqual([false, true, false, true, false, false, true]);
	});

	test('streaming re-parse touches only the tail and matches a full parse', () => {
		const doc = [
			'# Heading',
			'',
			'Intro paragraph with **bold** and a [link](https://example.com).',
			'Setext',
			'===',
			'',
			'- item one',
			'- item two',
			'',
			'  continued item',
			'',
			'1. first',
			'2. second',
			'',
			'```chart',
			'{"kind":"bar","data":[{"label":"a","value":1}]}',
			'```',
			'',
			'> quote',
			'lazy line',
			'',
			'para',
			'#',
			'next',
			'',
			'| a | b |',
			'|---|---|',
			'| 1 | 2 |',
			'',
			'    indented code',
			'',
			'```py',
			'print(1)',
			'',
			'print(2)',
			'```',
			'Last words.',
		].join('\n');
		type B = Pick<ParsedBlock, 'start' | 'firstLineEnd' | 'source'>;
		let prev: B[] = [];
		let prevText = '';
		let reparsedChars = 0;
		// Grow the text a few characters at a time, as a stream would.
		for (let n = 1; n <= doc.length; n += 3) {
			const text = doc.slice(0, n);
			const m = reparseFrom(prev, commonPrefix(prevText, text));
			const from = m === 0 ? 0 : prev[m].start;
			reparsedChars += text.length - from;
			const tail = parseBlocks(md, text.slice(from), from, {}).blocks;
			const next = [...prev.slice(0, m), ...tail];
			const full = parseBlocks(md, text, 0, {}).blocks;
			expect(next.map((b) => [b.start, b.source])).toEqual(full.map((b) => [b.start, b.source]));
			prev = next;
			prevText = text;
		}
		// Incremental work is a small fraction of re-parsing everything each time.
		const fullWork = Array.from({ length: Math.ceil(doc.length / 3) }, (_, i) => Math.min(doc.length, 1 + i * 3)).reduce((a, b) => a + b, 0);
		expect(reparsedChars).toBeLessThan(fullWork / 4);
	});

	test('reparseFrom: a block is final once the next block\'s first line is complete', () => {
		// "#" alone is a heading; "#x" would make it a lazy paragraph line: the paragraph is not final yet.
		const b1 = blocks('para\n#');
		expect(reparseFrom(b1, 'para\n#'.length)).toBe(0);
		const b2 = blocks('para\n# h\nmore');
		expect(b2.length).toBe(3);
		expect(reparseFrom(b2, 'para\n# h\nmore'.length)).toBe(1);
		expect(reparseFrom(b2, 3)).toBe(0);
	});

	test('task markers', () => {
		expect([taskMarker('[ ] todo'), taskMarker('[x] done'), taskMarker('[X]'), taskMarker('[y] no'), taskMarker('[ ]no')]).toEqual([
			{ checked: false, length: 4 },
			{ checked: true, length: 4 },
			{ checked: true, length: 3 },
			null,
			null,
		]);
	});

	test('HTML is never a token type that renders markup', () => {
		const types = new Set<string>();
		const walk = (ts: { type: string; children: unknown }[]) => ts.forEach((t) => (types.add(t.type), Array.isArray(t.children) && walk(t.children as never)));
		walk(md.parse('<div onclick=x>hi</div>\n\n<script>alert(1)</script> <b>x</b>', {}) as never);
		expect([...types].some((t) => t.startsWith('html'))).toBe(false);
	});

	test('pathological input parses quickly', () => {
		const t0 = performance.now();
		blocks('*'.repeat(20000) + '_'.repeat(20000) + '['.repeat(20000) + '`'.repeat(20000) + '>'.repeat(5000) + '\n' + '- '.repeat(2000) + 'x');
		blocks('$'.repeat(20000) + '\\['.repeat(5000), mdMath);
		expect(performance.now() - t0).toBeLessThan(1500);
	});
});

describe('math', () => {
	test('mayHaveMath: formulas yes, prices no', () => {
		for (const yes of ['$x$', 'a $x^2$ b', '$$\\int x$$', 'see \\(a+b\\)', '\\[x\\]', '$$\na\n$$']) expect(mayHaveMath(yes)).toBe(true);
		for (const no of ['costs $5', 'from $5 to $10', 'a $ b', 'echo $HOME', '']) expect(mayHaveMath(no)).toBe(false);
	});

	test('the lazy math check covers inline formulas with a dollar inside', () => {
		for (const src of ['A $\\text{Costs \\$1}$', '$\\$1$', 'A $a $$$', '$5\nnext $x$']) {
			const tokens = mdMath.parse(src, {}).flatMap((t) => t.children ?? []);
			expect(tokens.some((t) => t.type === 'math_inline')).toBe(true);
			expect(mayHaveMath(src)).toBe(true);
		}
		for (const src of ['1$x$', '$x$1', '\\$x$', '$5\n10$', '$x $']) expect(mayHaveMath(src)).toBe(false);
	});

	test('the lazy check follows texmath for multiline double dollars', () => {
		for (const src of ['$$x\nabc$$', '$$x\nabc\\$$$']) {
			expect(kinds(src, mdMath)).toEqual(['math_block']);
			expect(mayHaveMath(src)).toBe(true);
		}
		// texmath only allows a dollar as the last character of the block's body.
		const literal = '$$x\\$a\nabc$$';
		expect(mdMath.render(literal)).toBe(md.render(literal));
		expect(mayHaveMath(literal)).toBe(false);
	});

	test('a long line of prices stays cheap even when the only formula comes last', () => {
		const prices = '$5 '.repeat(100_000);
		const start = performance.now();
		expect(mayHaveMath(prices)).toBe(false);
		expect(mayHaveMath(prices + '$\\$1$')).toBe(true);
		expect(performance.now() - start).toBeLessThan(1500);
	});

	test('texmath tokens: inline, display, brackets, numbered; prices stay text', () => {
		const inline = (src: string) => mdMath.parseInline(src, {})[0].children!.filter((t) => t.type.startsWith('math')).map((t) => [t.type, t.content]);
		expect(inline('Energy $E=mc^2$ and \\(a+b\\).')).toEqual([
			['math_inline', 'E=mc^2'],
			['math_inline', 'a+b'],
		]);
		expect(inline('It costs $5 and $10.')).toEqual([]);
		expect(kinds('$$\na^2\n\n+ b^2\n$$\n\nText', mdMath)).toEqual(['math_block', 'paragraph_open']);
		expect(kinds('\\[\nx\n\\]', mdMath)).toEqual(['math_block']);
		const eq = blocks('$$E=mc^2$$ (1)', mdMath)[0].tokens[0];
		expect([eq.type, eq.content, eq.info]).toEqual(['math_block_eqno', 'E=mc^2', '1']);
	});
});

describe('highlight.js output reader', () => {
	test('keeps hljs spans and text; decodes only its escapes', () => {
		expect(parseHljs('<span class="hljs-keyword">const</span> x = <span class="hljs-string">&quot;a&lt;b&gt;&amp;&#x27;&quot;</span>;')).toEqual([
			{ classes: ['hljs-keyword'], children: ['const'] },
			' x = ',
			{ classes: ['hljs-string'], children: ['"a<b>&\'"'] },
			';',
		]);
		expect(parseHljs('<span class="hljs-title function_">f</span>')).toEqual([{ classes: ['hljs-title'], children: ['f'] }]);
		expect(parseHljs('&nbsp;&#60;')).toEqual(['&nbsp;&#60;']);
	});

	test('hostile "library output" stays text', () => {
		const flat = (nodes: ReturnType<typeof parseHljs>): string => nodes.map((n) => (typeof n === 'string' ? n : `[${n.classes.join(' ')}:${flat(n.children)}]`)).join('');
		expect(flat(parseHljs('<img src=x onerror=alert(1)><script>alert(1)</script>'))).toBe('<img src=x onerror=alert(1)><script>alert(1)</script>');
		expect(flat(parseHljs('<span class="hljs-string" onclick="x">a</span>'))).toBe('<span class="hljs-string" onclick="x">a</span>');
		expect(flat(parseHljs('<span class="evil x"><b>bold</b></span>'))).toBe('[:<b>bold</b>]');
		expect(flat(parseHljs('<span class="hljs-a">x</span></span></div>'))).toBe('[hljs-a:x]</span></div>');
		expect(flat(parseHljs("<span class='hljs-a'>x</span>"))).toBe("<span class='hljs-a'>x</span>");
		expect(flat(parseHljs('<SPAN class="hljs-a">x</SPAN>'))).toBe('<SPAN class="hljs-a">x</SPAN>');
		// nesting is capped: deeper spans become text
		const deep = parseHljs('<span class="hljs-a">'.repeat(40) + 'x');
		let depth = 0;
		for (let n: unknown = deep[0]; n && typeof n === 'object'; n = (n as { children: unknown[] }).children[0]) depth++;
		expect(depth).toBeLessThanOrEqual(25);
	});

	test('language labels and aliases', () => {
		expect(['ts', 'TSX', 'py', 'sh', 'zsh', 'yml', 'html', 'svelte', 'rs', 'md', 'toml', 'c++', 'kt', 'rb', 'docker', 'gql', 'js', 'go'].map(languageOf)).toEqual([
			'typescript', 'typescript', 'python', 'bash', 'bash', 'yaml', 'xml', 'xml', 'rust', 'markdown', 'ini', 'cpp', 'kotlin', 'ruby', 'dockerfile', 'graphql', 'javascript', 'go',
		]);
		expect([languageOf('brainfuck'), languageOf('')]).toEqual([null, null]);
	});
});

describe('rich blocks and components', () => {
	const valid = (doc: unknown) => {
		const r = validateDocument(doc, { lookup: getComponent });
		return r.ok ? [] : r.errors;
	};

	test('chart/genui JSON becomes a document; errors are readable', () => {
		const chart = embedDocument('chart', CHART_EXAMPLE);
		expect('doc' in chart && valid(chart.doc)).toEqual([]);
		if (getComponent('graph')) {
			const graph = embedDocument('graph', GRAPH_EXAMPLE);
			expect('doc' in graph && valid(graph.doc)).toEqual([]);
		}
		const genui = embedDocument('genui', GENUI_EXAMPLE);
		expect('doc' in genui && valid(genui.doc)).toEqual([]);
		expect(embedDocument('chart', '{"kind":')).toMatchObject({ error: expect.stringContaining('not valid') });
		expect(embedDocument('chart', '[1,2]')).toEqual({ error: 'the JSON must be an object' });
		expect(embedDocument('genui', '{"x":1}')).toMatchObject({ error: expect.stringContaining('node') });
		// the block decides the type; a chart kind given as "type" maps onto "kind" when that is a chart kind
		const typed = embedDocument('chart', '{"type":"line","id":"x","data":[{"label":"a","value":1}]}') as { doc: { root: Record<string, unknown> } };
		expect([typed.doc.root.type, typed.doc.root.id]).toEqual(['chart', 'chart']);
		if (getComponent('chart')?.props.kind?.values?.includes('line')) expect(typed.doc.root.kind).toBe('line');
		const doc = embedDocument('genui', '{"version":1,"id":"d","revision":1,"root":{"id":"r","type":"text","text":"hi"}}');
		expect('doc' in doc && valid(doc.doc)).toEqual([]);
	});

	test('mermaid CSS: only url(#fragment) survives', () => {
		expect(cleanCss('fill:url(#grad);background:url(https://evil/x.png);@import "https://evil/a.css";x:url( "javascript:1" )')).toBe('fill:url(#grad);background:none;x:none');
		expect(cleanCss('background:image-set("https://evil/a.png" 1x);x:url/**/(https://evil/b.png);@\\69mport "https://evil/c.css";')).not.toMatch(/evil|image-set|@import/i);
	});

	test('reference lines: markdown, code, diagram, icon and icon props', async () => {
		const text = describeComponents();
		for (const type of ['markdown', 'code', 'diagram', 'icon']) expect(text).toContain(`\n${type} — `);
		expect(text).toContain('  icon: icon name — leading icon');
		expect(text).not.toContain('"zoom-in"'); // the names are in the "icons" topic, and in validation errors
		expect(await getGuide('icons')).toContain('zoom-in');
	});

	test('the rich guide topic', async () => {
		const g = (await getGuide('rich'))!;
		expect(g).toContain('```mermaid');
		expect(g).toContain('```chart');
		expect(g).toContain('```genui');
		expect(g).toContain(CHART_EXAMPLE);
		expect(g.length).toBeLessThan(6000);
	});
});
