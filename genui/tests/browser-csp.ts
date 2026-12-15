// The app's Content-Security-Policy (src/app/csp.ts) in a real browser. The page loads itself
// twice in iframes: ?mode=strict under the app policy exactly as the build writes it, and
// ?mode=loose with the old `style-src 'self' 'unsafe-inline'` instead of the style
// directives. Each frame installs its policy as a <meta> (before anything but this script
// and the stylesheet loaded), records every securitypolicyviolation, and exercises: rich text
// (math, code, every advertised Mermaid type, ```chart / ```graph), the `diagram` component
// for every type, chart, graph, qrcode, lumencode (playing), a widget, an identicon, a
// spoken clip (blob: audio) and the audio unlock, the read-along highlight primitives, the
// scanner dialog open / close. The parent fails on ANY violation in the strict frame and
// compares every diagram between the two (element counts, text, sizes).
import { APP_STYLES, type CspApp, contentSecurityPolicy } from '../src/app/csp.ts';
import { browserAudioOut, encodeWav, base64 } from '../src/chat/voice.ts';
import { renderRich } from '../src/rich/rich.ts';
import { openScanner } from '../src/scan/scan.ts';
import { mount, until } from './harness.ts';

const mode = new URLSearchParams(location.search).get('mode');

/** The advertised types (the diagram component's summary, src/components/rich.ts). */
const DIAGRAMS: Record<string, string> = {
	flowchart: 'flowchart LR\n  A[Start here] --> B{Is it working?}\n  B -->|Yes| C[Ship it]\n  B -->|No| D[Fix the long label that wraps]\n  D --> B',
	sequenceDiagram: 'sequenceDiagram\n  participant P as Person\n  participant A as Agent\n  P->>A: Ask a question\n  A-->>P: Answer with a chart\n  Note over P,A: End-to-end encrypted',
	'stateDiagram-v2': 'stateDiagram-v2\n  [*] --> Idle\n  Idle --> Busy: send\n  Busy --> Idle: done\n  Busy --> [*]',
	classDiagram: 'classDiagram\n  class Animal {\n    +String name\n    +speak() void\n  }\n  Animal <|-- Dog\n  Animal <|-- Cat',
	erDiagram: 'erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  ORDER ||--|{ LINE_ITEM : contains\n  CUSTOMER {\n    string name\n    string email\n  }',
	gantt: 'gantt\n  title Release\n  dateFormat YYYY-MM-DD\n  section Build\n  Design :a1, 2025-01-01, 7d\n  Code   :after a1, 10d\n  section Ship\n  Test   :2025-01-15, 5d',
	timeline: 'timeline\n  title History\n  2019 : First idea\n  2021 : Prototype : Pilot users\n  2024 : Launch',
	mindmap: 'mindmap\n  root((Learning))\n    Words\n      Nouns\n      Verbs\n    Grammar\n    Listening',
	pie: 'pie title Time spent\n  "Reading" : 40\n  "Writing" : 25\n  "Speaking" : 35',
};

interface DiagramMetrics {
	width: number;
	height: number;
	counts: Record<string, number>;
	texts: string[];
	/** Sizes of the shapes mermaid sized from its text measurements. */
	boxes: [number, number][];
}

interface FrameResult {
	mode: string;
	policy: string;
	violations: string[];
	diagrams: Record<string, DiagramMetrics | string>;
	steps: string[];
	errors: string[];
}

// ---- inside a frame ------------------------------------------------------------------------

const APP: CspApp = {
	brand: { name: 'CSP test' },
	agent: { relay: 'wss://relay.example.com', e2e: true, sub3: 'https://sub3.dev' },
	allowedOrigins: [],
	account: { provider: 'sub3', product: 'acme/app', sandbox: false, gate: 'login', minLevel: 0, lang: 'auto' },
	capabilities: {},
} as unknown as CspApp;

function installPolicy(): string {
	let policy = contentSecurityPolicy('app', APP);
	if (mode === 'loose') policy = policy.replace(APP_STYLES.join('; '), "style-src 'self' 'unsafe-inline'");
	const meta = document.createElement('meta');
	meta.httpEquiv = 'Content-Security-Policy';
	meta.content = policy;
	document.head.prepend(meta);
	return policy;
}

function metrics(svg: SVGSVGElement): DiagramMetrics {
	const r = svg.getBoundingClientRect();
	const counts: Record<string, number> = {};
	for (const el of svg.querySelectorAll('*')) counts[el.localName] = (counts[el.localName] ?? 0) + 1;
	const texts = [...svg.querySelectorAll('text, foreignObject')].map((t) => (t.textContent ?? '').trim().replace(/\s+/g, ' ')).filter(Boolean);
	const boxes = [...svg.querySelectorAll<SVGGraphicsElement>('rect, polygon, circle, ellipse')].map((s) => {
		const b = s.getBBox();
		return [Math.round(b.width), Math.round(b.height)] as [number, number];
	});
	return { width: Math.round(r.width), height: Math.round(r.height), counts, texts, boxes };
}

async function frame(): Promise<FrameResult> {
	const policy = installPolicy();
	const violations: string[] = [];
	let current = 'start';
	document.addEventListener('securitypolicyviolation', (e) =>
		violations.push(`[${current}] ${e.effectiveDirective} ${e.blockedURI || ''} ${(e.sample || '').slice(0, 60)} at ${e.sourceFile.split('/').pop()}:${e.lineNumber}`.replace(/\s+/g, ' ')),
	);
	const out: FrameResult = { mode: mode!, policy, violations, diagrams: {}, steps: [], errors: [] };
	const step = async (name: string, fn: () => Promise<void>) => {
		current = name;
		try {
			await fn();
			out.steps.push(name);
		} catch (e) {
			out.errors.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
		}
	};
	const doc = (root: unknown) => ({ version: 1, id: 'd', revision: 1, root });

	// The policy is in force and reported: a style attribute must be refused (then forgotten).
	await step('canary: a style attribute is refused', async () => {
		const p = document.createElement('p');
		document.body.append(p);
		p.setAttribute('style', 'color: rgb(1, 2, 3)');
		await new Promise((r) => setTimeout(r, 50));
		const refused = getComputedStyle(p).color !== 'rgb(1, 2, 3)';
		p.remove();
		const reported = violations.findIndex((v) => v.includes('style-src-attr'));
		if (mode === 'strict' && (!refused || reported < 0)) throw new Error(`not refused (applied: ${!refused}, reported: ${reported >= 0})`);
		if (mode === 'loose' && refused) throw new Error('refused under the loose policy');
		if (reported >= 0) violations.splice(reported, 1);
	});

	// Every diagram type through the `diagram` component, one at a time (each in view).
	for (const [type, source] of Object.entries(DIAGRAMS)) {
		await step(`diagram ${type}`, async () => {
			const t = mount(doc({ id: 'dg', type: 'diagram', source }));
			try {
				const fig = await until(() => {
					const f = t.el.querySelector<HTMLElement>('.g-rich-diagram');
					return f && f.dataset.state !== 'loading' ? f : null;
				}, `${type} drawn`, 20_000);
				if (fig.dataset.state !== 'ready') throw new Error(fig.querySelector('.g-rich-diagram-problem')?.textContent ?? 'not drawn');
				out.diagrams[type] = metrics(fig.querySelector<SVGSVGElement>('.g-rich-diagram-body svg')!);
			} finally {
				t.done();
			}
		});
	}

	await step('rich text: math, code, mermaid, chart and graph blocks', async () => {
		const el = document.createElement('div');
		document.body.append(el);
		const fences = Object.values(DIAGRAMS).slice(0, 3).map((s) => '```mermaid\n' + s + '\n```').join('\n\n');
		renderRich(el, `# Title\n\nInline $e^{i\\pi} + 1 = 0$ and display:\n\n$$\\int_0^1 x^2\\,dx = \\frac{1}{3}$$\n\n\`\`\`ts\nconst x: number = 1; // code\n\`\`\`\n\n${fences}\n\n\`\`\`chart\n{"kind":"line","categories":["a","b"],"series":[{"data":[1,2]}]}\n\`\`\`\n\n\`\`\`graph\n{"functions":[{"fn":"sin(x)"}]}\n\`\`\`\n\n| a | b |\n|---|---|\n| 1 | 2 |`);
		await until(() => el.querySelector('.katex'), 'math rendered', 15_000);
		await until(() => el.querySelector('.hljs, .g-code-block [class*="hljs-"]'), 'code highlighted', 15_000);
		await until(() => el.querySelectorAll('.g-rich-diagram[data-state="ready"]').length === 3, 'diagrams in text', 20_000);
		await until(() => el.querySelector('.g-chart svg') && el.querySelector('.g-graph svg'), 'chart and graph blocks', 10_000);
		el.remove();
	});

	await step('chart, graph, qrcode, identicon', async () => {
		const t = mount(
			doc({
				id: 'root',
				type: 'column',
				children: [
					{ id: 'c', type: 'chart', kind: 'pie', data: [{ label: 'a', value: 1 }, { label: 'b', value: 2 }] },
					{ id: 'g', type: 'graph', functions: [{ implicit: 'x^2 + y^2 = 4' }], params: [{ name: 'a', min: 0, max: 1 }], equal: true },
					{ id: 'q', type: 'qrcode', value: 'https://example.com', download: true },
					{ id: 'i', type: 'identicon', value: '0x0000000000000000000000000000000000000001' },
				],
			}),
		);
		await until(() => t.el.querySelector('.g-chart-mark') && t.el.querySelector('.g-graph-curves path') && t.el.querySelector('.g-qrcode svg'), 'drawn', 10_000);
		await until(() => t.el.querySelector('.g-identicon[data-loaded]'), 'identicon', 10_000);
		t.done();
	});

	await step('lumencode plays', async () => {
		const t = mount(doc({ id: 'l', type: 'lumencode', text: 'hello '.repeat(200) }));
		const start = await until(() => t.el.querySelector<HTMLButtonElement>('.g-lumen-start'), 'Start', 10_000);
		await until(() => !start.disabled, 'ready to start', 10_000);
		start.click();
		await until(() => t.el.querySelector('.g-lumen')?.getAttribute('data-state') === 'playing', 'playing', 10_000);
		await new Promise((r) => setTimeout(r, 400));
		t.done();
	});

	await step('widget runs in the sandbox frame', async () => {
		const t = mount(doc({ id: 'w', type: 'widget', title: 'w', html: '<style>p{color:var(--accent)}</style><p id="x" style="font-weight:600">hi</p><script>genui.set(1)</script>', bind: 'out' }));
		await until(() => t.runtime.host.snapshot().state?.out === 1, 'the widget ran', 20_000);
		t.done();
	});

	await step('spoken clip (blob: audio), unlock, read-along highlight', async () => {
		const out = browserAudioOut(() => 'en');
		out.unlock();
		const samples = new Float32Array(1600).map((_, i) => Math.sin(i / 4) * 0.1);
		await Promise.race([out.play(`data:audio/wav;base64,${base64(encodeWav(samples))}`), new Promise((r) => setTimeout(r, 3000))]);
		// The read-along view: CSS Custom Highlights over the rich text, or a positioned bar.
		const p = document.createElement('p');
		p.textContent = 'Read this sentence aloud.';
		document.body.append(p);
		const range = new Range();
		range.setStart(p.firstChild!, 0);
		range.setEnd(p.firstChild!, 4);
		if (typeof Highlight === 'function') CSS.highlights.set('c-ra-word', new Highlight(range));
		const bar = document.createElement('div');
		bar.className = 'c-ra-mark';
		bar.style.top = '4px';
		bar.style.height = '12px';
		p.append(bar);
		await new Promise((r) => setTimeout(r, 100));
		CSS.highlights?.delete('c-ra-word');
		p.remove();
	});

	await step('scanner dialog opens and closes', async () => {
		const abort = new AbortController();
		const done = openScanner({ kinds: ['qr', 'lumen'], signal: abort.signal });
		await until(() => document.querySelector('dialog[open]'), 'scanner open', 10_000);
		await new Promise((r) => setTimeout(r, 500));
		abort.abort();
		await done;
		await until(() => !document.querySelector('dialog[open]'), 'scanner closed', 5000);
	});

	await new Promise((r) => setTimeout(r, 300)); // late reports
	return out;
}

// ---- the parent ----------------------------------------------------------------------------

function run(which: string): Promise<FrameResult> {
	return new Promise((resolve, reject) => {
		const f = document.createElement('iframe');
		f.src = `${location.pathname}?mode=${which}`;
		f.style.width = '1000px';
		f.style.height = '900px';
		const timer = setTimeout(() => reject(new Error(`${which} frame: no result after 150 s`)), 150_000);
		addEventListener('message', function on(e) {
			if (e.source !== f.contentWindow || (e.data as FrameResult)?.mode !== which) return;
			removeEventListener('message', on);
			clearTimeout(timer);
			f.remove();
			resolve(e.data as FrameResult);
		});
		document.body.append(f);
	});
}

const near = (a: number, b: number) => Math.abs(a - b) <= Math.max(2, Math.max(a, b) * 0.02);

function compare(type: string, s: DiagramMetrics | string | undefined, l: DiagramMetrics | string | undefined): string | null {
	if (!s || typeof s === 'string' || !l || typeof l === 'string') return `${type}: not drawn (strict ${typeof s === 'object' ? 'ok' : s}, loose ${typeof l === 'object' ? 'ok' : l})`;
	if (!near(s.width, l.width) || !near(s.height, l.height)) return `${type}: size ${s.width}×${s.height} vs ${l.width}×${l.height}`;
	if (JSON.stringify(s.counts) !== JSON.stringify(l.counts)) return `${type}: elements ${JSON.stringify(s.counts)} vs ${JSON.stringify(l.counts)}`;
	if (JSON.stringify(s.texts) !== JSON.stringify(l.texts)) return `${type}: text ${JSON.stringify(s.texts)} vs ${JSON.stringify(l.texts)}`;
	const off = s.boxes.findIndex((b, i) => !near(b[0], l.boxes[i][0]) || !near(b[1], l.boxes[i][1]));
	if (off >= 0) return `${type}: shape ${off} ${s.boxes[off].join('×')} vs ${l.boxes[off].join('×')}`;
	return null;
}

async function parent(): Promise<void> {
	const lines: string[] = [];
	const failures: string[] = [];
	try {
		const strict = await run('strict');
		const loose = await run('loose');
		lines.push(`policy: ${strict.policy}`);
		for (const r of [strict, loose]) for (const e of r.errors) failures.push(`${r.mode}: ${e}`);
		const counted = (list: string[]) => [...list.reduce((m, v) => m.set(v, (m.get(v) ?? 0) + 1), new Map<string, number>())].map(([v, n]) => (n > 1 ? `${v} (×${n})` : v));
		for (const v of counted(strict.violations)) failures.push(`strict violation: ${v}`);
		for (const v of counted(loose.violations)) failures.push(`loose violation: ${v}`);
		for (const type of Object.keys(DIAGRAMS)) {
			const problem = compare(type, strict.diagrams[type], loose.diagrams[type]);
			const m = strict.diagrams[type];
			if (problem) failures.push(problem);
			else if (typeof m === 'object') lines.push(`${type}: same under both (${m.width}×${m.height}, ${Object.values(m.counts).reduce((a, b) => a + b, 0)} elements, ${m.texts.length} texts)`);
		}
		lines.push(`steps (strict): ${strict.steps.length}, violations: strict ${strict.violations.length}, loose ${loose.violations.length}`);
	} catch (e) {
		failures.push(e instanceof Error ? e.message : String(e));
	}
	const out = document.createElement('pre');
	out.id = 'result';
	out.textContent = `${failures.length ? 'FAIL' : 'PASS'} ${failures.length ? `${failures.length} problems` : '1/1'}\n${[...failures.map((f) => `✗ ${f}`), ...lines].join('\n')}`;
	document.body.append(out);
}

if (mode) void frame().then((r) => postToParent(r), (e) => postToParent({ mode: mode!, policy: '', violations: [], diagrams: {}, steps: [], errors: [String(e)] }));
else void parent();

function postToParent(r: FrameResult) {
	window.parent.postMessage(r, location.origin);
}
