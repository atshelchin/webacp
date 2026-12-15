// Renders tests/gallery.json for visual review and screenshots (served by `bun tests/browser-run.ts --serve`).
// Sets body[data-ready] once rendered.
// Query: ?theme=light|dark|system &primary=%23e11d48 &accent=%23… &dialog (open it) &toast (show toasts)
// &frame=390 (narrow frame width in px: headless Chrome cannot make the window narrower than ~500px)
import { createToaster } from '../src/components/feedback.ts';
import { preloadComponents } from '../src/core/registry.ts';
import { createRuntime } from '../src/core/runtime.ts';
import { type AppearanceMode, applyTheme } from '../src/styles/theme.ts';
import gallery from './gallery.json';
import clip from './assets/clip.mp4';
import vtt from './assets/clip.vtt';
import poster from './assets/poster.jpg';
import speech from './assets/speech.wav';

// The document names media fixtures as "assets/…"; the bundler copies them next to the
// page under hashed names, so point those URLs at the copies (any static server works).
const assets: Record<string, string> = { 'assets/clip.mp4': clip, 'assets/clip.vtt': vtt, 'assets/poster.jpg': poster, 'assets/speech.wav': speech };
const doc = JSON.parse(JSON.stringify(gallery), (_, v) => (typeof v === 'string' && assets[v]) || v);

const q = new URLSearchParams(location.search);
applyTheme({ primaryColor: q.get('primary') ?? undefined, accentColor: q.get('accent') ?? undefined }, (q.get('theme') ?? 'system') as AppearanceMode);
const toast = createToaster(document.getElementById('toasts')!);
const app = document.getElementById('app')!;
const frame = Number(q.get('frame'));
if (frame > 0) app.classList.add('frame'), app.style.setProperty('--frame', `${frame}px`);
await preloadComponents(); // screenshots show the components, not their loading placeholders
const rt = createRuntime({ mount: app, onToast: toast, onError: (m) => console.error('[genui]', m) });
const r = rt.host.applyDocument(doc);
if (!r.ok) app.textContent = r.errors!.join('\n');
requestAnimationFrame(() => (document.body.dataset.ready = '1'));
if (q.has('dialog')) rt.host.applyPatch({ type: 'patch', document: 'gallery', baseRevision: 1, operations: [{ op: 'setState', path: 'ui.dialog', value: true }] });
if (q.has('toast')) {
	setTimeout(() => {
		toast('Lesson saved for later', 'info');
		toast('Welcome aboard, Ada!', 'success');
	}, 50);
}
