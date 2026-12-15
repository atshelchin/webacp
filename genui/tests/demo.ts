// Renders one showcase document, tests/docs/<name>.json, for review and screenshots
// (served by `bun tests/browser-run.ts --serve`, or `--shot <name> --out x.png`).
// Query: ?doc=<name> &theme=light|dark|system &primary=%23e11d48 &accent=%23… &frame=390
// (frame: a narrow column of that many px; headless Chrome cannot make the window narrower
// than ~500px). Sets body[data-ready] once rendered; errors are shown on the page.
import { createToaster } from '../src/components/feedback.ts';
import { preloadComponents } from '../src/core/registry.ts';
import { createRuntime } from '../src/core/runtime.ts';
import { type AppearanceMode, applyTheme } from '../src/styles/theme.ts';

const q = new URLSearchParams(location.search);
const theme = q.get('theme');
applyTheme({ primaryColor: q.get('primary') ?? undefined, accentColor: q.get('accent') ?? undefined }, theme === 'light' || theme === 'dark' ? theme : ('system' as AppearanceMode));
const app = document.getElementById('app')!;
const frame = Number(q.get('frame'));
if (frame > 0) Object.assign(app.style, { maxWidth: `${frame}px`, margin: '0 auto' });
const toast = createToaster(document.getElementById('toasts')!);

function fail(lines: string[]) {
	const pre = document.createElement('pre');
	pre.className = 'demo-errors';
	pre.textContent = lines.join('\n');
	app.replaceChildren(pre);
	console.error(lines.join('\n'));
}

async function show() {
	const name = q.get('doc') ?? 'sample';
	if (!/^[\w-]+$/.test(name)) return fail([`invalid doc name "${name}"`]);
	const res = await fetch(`./docs/${name}.json`);
	if (!res.ok) return fail([`tests/docs/${name}.json: ${res.status}`]);
	const doc = await res.json();
	document.title = `${name} · GenUI demo`;
	await preloadComponents(); // screenshots show the components, not their loading placeholders
	const rt = createRuntime({ mount: app, onToast: toast, onError: (m) => console.error('[genui]', m) });
	const r = rt.host.applyDocument(doc);
	if (!r.ok) fail(r.errors ?? []);
	(window as unknown as { runtime: typeof rt }).runtime = rt;
}

void show()
	.catch((e) => fail([String(e)]))
	.finally(() => requestAnimationFrame(() => (document.body.dataset.ready = '1')));
