// The agent's reference for `widget` and `model`: guide topic "widget" (src/core/guides.ts),
// sent only when the agent asks for it. Adapted from the reference demo's WIDGET_GUIDE.
import { VENDOR_LIBS } from '../vendor/index.ts';

export function widgetGuide(): string {
	const libs = Object.entries(VENDOR_LIBS)
		.map(([name, l]) => `- ${name}: ${l.summary}`)
		.join('\n');
	return `WIDGETS: {"type":"widget","html":"…"} shows agent-written HTML with inline <style> and <script> (a calculator, a converter, a small tool or game, a step-through, an editable table, a 3D scene, a simulation) in the conversation.

When NOT to use one: prefer the ordinary components (form, input, slider, table, chart, list, tabs…) and the dedicated figure components (chart, graph, calc…) whenever they can do it; they are faster, accessible, match the app and cost nothing to review. Use a widget only for interaction they cannot do, keep it small and about one idea, and put explanations in the conversation, not inside the widget.

THE SANDBOX (enforced by the browser, not by convention)
- The widget runs in an isolated frame with an opaque origin: it cannot read the page, its storage, the account or the person's computer, cannot open windows or pop-ups, submit forms, download or navigate the page.
- It has NO network: fetch, XMLHttpRequest, WebSocket, EventSource and sendBeacon always fail (connect-src 'none'), and WebRTC is not there. Data comes in through genui.data; results go out through genui.set / genui.send.
- Built-in libraries, no network and no approval needed: const THREE = (await genui.lib('three')).THREE. Available:
${libs}
- Anything from another site (a CDN script, a web font, an image URL) is blocked unless you list its origin in "external" (["https://cdn.example.com"], at most 5, https only, origin only). The person then sees a card asking whether to allow it, and the widget runs only if they agree — many will not. So avoid external code: use the built-in libraries, inline SVG and data: URLs.
- Inline event handler attributes (onclick="…") work; so do inline and module scripts, eval and blob: workers. Not available: declarative shadow DOM (<template shadowrootmode> stays a plain template; use attachShadow), resource hints (<link rel=preconnect|preload|prefetch…> are dropped) and links to web pages (an <a href="https://…"> loses its href).

PROPS: html (required), title, data (any JSON; bind it to state, e.g. {"bind":"quiz"}, and the widget sees changes live), bind (a state path: genui.set(value) writes there), external, height ("sm" | "md" | "lg" | "xl": the first height before the content measures itself).

THE BRIDGE: window.genui (the reference demo called it webacp: use genui.* instead; webacp.reply(text) becomes genui.send(name, payload))
- genui.data — the JSON from the "data" prop; genui.onData(fn) runs fn(data) when it changes.
- genui.set(value) — writes ONE JSON value (≤ 64 KB) to the state path in "bind": the widget's single output, visible to you in later events and ui_get. Use it for the result (the computed value, the chosen option, the edited table).
- await genui.api(path, { method?, query?, body? }) — calls a zero-dependency Bun TypeScript endpoint in this app's \`api/\` folder (\`ctx.db()\` SQLite, \`ctx.files\`) at zero LLM token cost; \`genui.apiRaw(...)\` returns \`{ ok, status, body, error }\` without throwing.
- await genui.send(name, payload?, label?) — sends you an event (name like "check_answer", payload an object ≤ 32 KB, label one short sentence shown as the person's action). It costs a turn, so it works only right after the person clicked or typed in this widget and at most 3 in a row, then one per 2 s; it resolves false when dropped. Never call it from a timer or a loop.
- genui.theme() — { dark, bg, surface, panel, text, muted, line, accent, ok, warn, bad, palette: [6 colors], font, mono }; genui.onTheme(fn) when the person switches light/dark.
- await genui.copy(text) — copies on a click (the kit's copy buttons do it for you).
- genui.tex(root?) — renders every element with class "tex" (LaTeX source as its text; <div class="tex"> for display math) with KaTeX; runs by itself once the page has .tex elements.
- genui.loop(el, frame) — runs frame(t) on animation frames only while el is on screen and the widget is visible; returns { stop, wake }.
- genui.resize() — the height follows the content by itself; call it only after changes the page cannot see.
- genui.mode ('inline' | 'sheet' | 'fullscreen'; the html element gets classes expanded / fullscreen) and the window event "genui:layout" when it changes.

THE DESIGN KIT (already styled with the app's tokens, light and dark; do not restyle it, add CSS only for what it lacks):
- layout: <div class="app"> around everything (a calm single column, max 560 px); .section (a group with a top rule) with <div class="section-title">; .stack (vertical gap; .tight), .row (horizontal; .between, .end; a child with .grow takes the rest), .grid2 (two columns that wrap).
- type: .hero > .label + .value + .sub for the one number or result that matters most; .muted, .small, .mono, .num.
- controls: .field > label + input/select/textarea (+ .hint); buttons are plain by default, class "primary" for the main action, "ghost" for minor ones, "danger" for destructive ones, "block" for full width, "sm" for small, "icon" for a square icon button; .input-group joins an input and a button; .segmented > button.on (or aria-pressed="true") for 2–4 modes; label.check for checkboxes.
- values: .copyable > <span id="x">long value</span> + <button data-copy="#x"></button> (copy icon and feedback come with it) for addresses, hashes, keys, codes; .list > .item (label left, .value right) for key–value facts; .badge (.ok .warn .bad); .chip.
- feedback: .status (.ok .warn .error) right under the action it reports on (hidden while empty); .empty for nothing-yet states; <details class="advanced"><summary>…</summary>…</details> for what most people do not need.
- figures: .flow > .node + .edge, .stats > div > b + small, table (th, td; .num), .tex.
- colors only from the CSS variables: --text --muted --faint --line --bg --surface --panel --hover --accent --accent-fg --accent-soft --ok --warn --bad, and --c1 … --c6 for data series (the same palette as the app's charts). No other colors, gradients, shadows, emoji icons or custom fonts.

3D AND PHYSICS, when the idea calls for them (never just to look fancy), through the kit's helpers so every scene shares the app's look (palette, studio light, soft shadows, the same controls, paused off screen, reduced motion respected); do not set up renderers, lights, colors or loops yourself:
- 3D (three.js): <div id="scene"></div><script type="module">const v = await genui.three('#scene', { camera: [3, 2.2, 4] }); const { THREE } = v; v.add(new THREE.Mesh(new THREE.SphereGeometry(0.8, 64, 32), v.mat(1))); v.fit(); v.frame((t) => { /* animate */ });</script>. v.mat(1…6 | 'accent' | 'neutral') is the house material; v.add(obj) adds with shadows; v.fit(obj?) frames it; v.reset(); v.scene, v.camera, v.renderer, v.controls; options: ground (true), groundY, autoRotate, fov, camera, targetY. Other three.js parts: const { THREE, OrbitControls, GLTFLoader, RoomEnvironment } = await genui.lib('three') (there is no import map: do not import 'three').
- A .glb model: await v.model(base64OrArrayBuffer, { color: 1…6 | 'parts' | 'keep' }) or await genui.model('#scene', bytes, opts); to just show one, use the "model" component instead. The sandbox cannot fetch URLs.
- 2D physics (matter.js): <div id="world"></div><script type="module">const w = await genui.physics('#world'); w.box(120, 40, 60, 60, { color: 2 }); w.ball(200, 20, 24);</script>. w.Matter, w.engine, w.world, w.width, w.height, w.add(body, { color }), w.clear(); bodies take palette slots (color: 1…6 | 'accent'); dragging works with mouse and touch.
- d3 only for custom data drawings the chart components cannot do: const d3 = await genui.lib('d3'); color with var(--c1)… or genui.theme().palette.
- Anything animated: give a reset (and a play/pause when it runs on its own); keep it light enough for a phone.

DESIGN IT FOR A REAL PERSON:
1. The most important thing first and largest (the result, the balance, the answer), in a .hero.
2. One primary action per view; everything else plain or ghost. Rarely more than three buttons in sight; put the rest in sections or behind details.
3. Group related things into sections with short plain titles, in the order people use them.
4. Plain words in labels and buttons ("Address", "Send", "Sign a message"), no spec names or jargon; a short hint only where it truly helps.
5. Dangerous or rare things are hidden until asked for (private keys, recovery phrases, raw data, settings) inside details.advanced, with a .status.warn when shown.
6. Every action answers where it happened: disable the button and say what is happening while it works, then a .status with the outcome or a clear error; empty states say what to do first.
7. Sensible defaults filled in; labels above fields (never placeholder-only); numbers aligned with .num; long values in .copyable, never overflowing.
8. Single column that works from 320 px; touch targets at least 40 px (the kit's sizes); no fixed widths.
Before sending, review your HTML against these eight points and fix what fails.

Example of the shape (a wallet), to adapt, not copy:
<div class="app">
  <div class="hero"><span class="label">Balance · Sepolia</span><span class="value" id="bal">0.00 ETH</span></div>
  <div class="copyable"><span id="addr">0x71C7…9A3f</span><button data-copy="#addr"></button></div>
  <div class="row"><button class="primary grow" id="send-open">Send</button><button class="grow" id="refresh">Refresh</button></div>
  <div class="section"><div class="section-title">Send</div>
    <div class="field"><label for="to">To</label><input id="to" placeholder="0x…"></div>
    <div class="field"><label for="amt">Amount</label><div class="input-group"><input id="amt" inputmode="decimal" value="0.01"><button class="sm">Max</button></div></div>
    <button class="primary block" id="review">Review</button><div class="status" id="send-status"></div>
  </div>
  <details class="advanced"><summary>Recovery phrase</summary><div class="status warn">Anyone with these words owns this wallet.</div></details>
</div>
<script>document.getElementById('review').onclick = () => genui.send('review_transfer', { to: document.getElementById('to').value, amount: document.getElementById('amt').value }, 'Reviewed a transfer');</script>

MODELS: {"type":"model","src":"/app/models/chair.glb"} (a same-origin path) or {"type":"model","data":"<base64 .glb>"} (bindable: e.g. a file the person's computer read), color "c1"…"c6" | "parts" | "keep", caption, title. Studio light, soft shadow, palette colors, drag to turn, pinch or scroll to zoom, Reset view and full screen come with it.`;
}
