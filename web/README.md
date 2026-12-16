# webacp.dev (SvelteKit)

One site, one Worker: the home page and the installers (`/`, `/install.sh`, `/install.ps1`), the demo (`/demo`) and
the console (`/console`). The demo and the console share webacp.dev's origin, so a wallet sign-in, the browser key and
the computers' permissions are the same in both; it is also the origin computers let manage them (`../docs/DESIGN.md`
§16).

## The console (`/console`)

Your computers, their agents and your membership, from any browser: sign in with the wallet your computers signed in
with (`webacp login`); see each computer; install an agent, sign it in (a link, a one-time code, a pasted code), set
its API key, let goose use Claude Code's sign-in; open a terminal on it (its own shell); see and revoke the browsers
that use it; restart webacp; become a member or renew on sub3 (product `webacp/relay`, tier `pro`).
`console-redirect/` is the Worker that sends console.webacp.dev, where it first was, here.

## The demo (`/demo`)


A ChatGPT-style web app that uses the agents on your computers through webacp, written against `../docs/PROTOCOL.en.md`:

- pairing (one page key for any number of devices) with the six-digit check code, or by scanning the QR code `webacp link` shows on a computer that is already set up;
- signed connections, end-to-end encrypted;
- a chat with the agent: streamed Markdown with code highlighting and math, collapsible thoughts, tool rows, a plan checklist, permission cards answered in the page (1–9 on the keyboard);
- attachments: pick, paste or drop images and files; long pasted text becomes a card;
- folders from the page: breadcrumbs, filter or type a path, recent folders, "use" on every row, cached listings, make one, share another by picking it in a tree of the computer's folders (home, disks; `_webacp/browse`) or typing it (no need to log in to the computer);
- switching conversations is instant (the kept copy shows; the agent reopens when you write), and starting or stopping the channel's agent is serialized, so overlapping clicks cannot collide; the device updates itself when the page needs a newer one;
- conversations are kept in this browser (IndexedDB) with everything the page drew, so a reload brings them back as they were; the agent is taken back if it still runs, else the next message reopens its session (`session/load`, replay hidden);
- reconnects by itself (backoff, network back, tab visible) and takes the agent back, so a dropped connection does not end the conversation;
- scan the QR code of `webacp link` with the camera (or a photo of it) to use a computer that is already set up;
- keep writing while the agent works: messages queue up (or "Send now" stops the turn); ↑ / ↓ bring back earlier prompts, and the unsent draft;
- voice: record a voice message (16 kHz WAV; transcribed locally by `webacp-speech` or handed to the agent), "Read aloud" on every reply, and a voice conversation that listens, sends when you pause, and speaks the reply as it streams, with the computer's own local voices (`_webacp/speech/say`) or the browser's;
- made for phones first: the composer at the bottom, one row of chips, no zoom on focus, the keyboard taken into account, drawers with a backdrop;
- model and thinking-effort pickers (ACP session config options) and the permission mode;
- picking up the agent left running after a reload (`_webacp/resume`), and past sessions reopened through `session/load`;
- device online status (`/v1/presence`).

**Page tools.** The page registers tools, with `instructions` telling the agent when to use them (`src/lib/demo/tools/tools.ts`). Each can be switched off in the "This page" panel, which also shows every call:

| Group | Tools |
|---|---|
| In the conversation | `show_graph`, `show_chart` (figures the page draws), `show_widget` (a small interactive piece in a sandboxed frame; it can answer with `webacp.reply`), `ask_user` (a form), `show_toast` |
| The site's own data | `notes_list`, `notes_read`, `notes_save`, `notes_delete` (notes kept in this browser) |
| This browser | `device_info`, `get_location`, `clipboard_read`, `clipboard_write`, `notify`, `take_photo`, `pick_files`, `speak`, `open_url` |

Anything that needs the person (camera, files, opening a link, a form) shows a card in the conversation; the person acts or declines there.

**Answers that read like an article.** The page, not the model, owns the look (`INSTRUCTIONS` in `src/lib/demo/tools/tools.ts`):

- Explanations are Markdown with KaTeX math in the message itself; figures are few, small and about one idea each. While a message streams in, the page draws it once a frame and redraws only its last block or two (`render/markdown.ts` `renderBlocks`); KaTeX is loaded the first time a message may have math.
- Semantic components, drawn by the page in its own style; the agent gives only the content:
  - charts (`ChartCard.svelte`: bar, line, area, pie, donut, scatter; values on hover or tap);
  - function graphs (`GraphCard.svelte`, function-plot: functions, implicit curves like y² = x³ + 7, points, lines, `params` as sliders);
  - diagrams (`MermaidBlock.svelte`: flowcharts, sequence diagrams, timelines, mind maps, state diagrams, in the page's colors).
- The agent writes them right in its message as ```chart / ```graph (JSON) and ```mermaid blocks (`blocks.ts` cuts the message; `RichText.svelte` renders each part, keyed so a finished figure is not redrawn while the rest streams), or with the tools `show_graph` / `show_chart`.
- `show_widget` is for the rest: it sits in one soft card the page provides, with a design kit inside (`widgetKit.ts`: `.app`, `.section`, `.field`, `.hero`, `.copyable` with `data-copy`, `.list`, `.segmented`, `.status`, `details.advanced`, buttons `primary` / `ghost` / `danger`, plus `.flow`, `.stats`, `.tex`), and its description carries eight UX rules and an example to adapt, with a self-review before showing it.
- 3D and physics in one house style: `webacp.three(el)` (three.js, loaded on demand: studio light, environment reflections, soft ground shadow, palette materials `v.mat(1…6)`, orbit controls, `v.fit()`, `v.model(glb)` for models made e.g. with forma) and `webacp.physics(el)` (matter.js: palette bodies with rounded corners, floor and walls, dragging); both pause off screen and respect reduced motion.
- `show_model`: a 3D model in the same 3D style. Agents write it in the forma engine's Forma-Pipe language and the page builds it inside a sandboxed opaque-origin frame on `preview.webacp.dev/forma/` (`forma.ts`: forma's WASM from jsDelivr, loaded on demand in the preview origin so zero CDN script runs on `webacp.dev`; GPL-3.0, not bundled), answering with forma's report or its error to fix; `forma_spec` gives the language. An existing .glb on the computer comes by path (`x-webacp-file`). In widgets, `v.forma(code)` rebuilds a model live (parametric shapes with sliders).
- One palette for everything: the page's tokens (`--accent`, and `--c1` … `--c6` for data, light and dark) are passed into widgets and used by graphs; the agent picks a slot (`c2`), never its own colors.
- Every figure gets an id (`fig-1`, …). An agent that works quietly and answers at the end (as Claude Code does) writes one article and puts `{{fig-1}}` on a line where each figure belongs; the page moves the figure there.

The protocol code is the shared browser client in [`../clients/ts/`](../clients/ts/index.ts) (keys, pairing, signing, encryption with WebCrypto only, the connection and JSON-RPC), which GenUI uses too. That is all an app needs. In `src/lib/`, `pairing.ts` keeps this site's pairings in IndexedDB, `account.ts` its wallet sign-in, `webacp.ts` adds the `connecting` status; the rest is the demo's interface:

- `src/lib/demo/chat/`: the state and every protocol call the demo makes. `chat.svelte.ts` is one conversation
  (`Chat`): its state and the methods components call, done by its parts in the same folder (`connection.ts`,
  `lifecycle.ts`, `turns.ts`, `permissions.ts`, `page-tools.svelte.ts`, `speech.ts`, `files.ts`,
  `conversations.svelte.ts`, …); `hub.svelte.ts` holds the page's conversations and `shared.svelte.ts` what they share;
- the chat UI, by area: `ui/` (the sidebar, the composer, icons from Lucide), `cards/` (thoughts, tool rows,
  permission, plan, form and device cards), `render/` (Markdown, rich blocks, graphs, charts, diagrams, widgets),
  `files/` (attachments, files and folders), `voice/`, `devices/` (pairing, the QR scanner, agent install hints),
  `settings/`, `tools/` (the page tools and their panel), `coach/` (the goal loop the demo brings);
- `src/routes/demo/+page.svelte`: the layout; `src/routes/+page.svelte`: the home page.

```sh
npm install
npm run dev           # http://localhost:5280
npm run dev:preview   # the other origin, ../preview, on http://localhost:5282 (widgets, web pages from files)
npm run check
npm run deploy        # preview.webacp.dev, then webacp.dev
```

Widgets, web pages from the computer, and the Forma-3D runner are isolated on another origin, `preview.webacp.dev`
(`../preview/`, static files), never on webacp.dev, so every page here runs only its own scripts
(`scripts/headers.mjs`, `../docs/DESIGN.md` §17). A build names that origin with `VITE_PREVIEW_ORIGIN` (default
`https://preview.webacp.dev`; the dev server uses `http://localhost:5282`).

Run the relay first (see `../CONTRIBUTING.md`, or `make dev-relay`), then click "Connect your computer".

## Tests

Real relay, real `webacp` (fake agents unless noted), the built site in headless Chrome (`playwright-core`, the
system's Chrome):

```sh
VITE_PREVIEW_ORIGIN=http://localhost:5282 npm run build && npx wrangler dev --port 5281 &   # DEMO_URL / SITE to point the tests at it
npm run dev:preview &
# a relay on ws://127.0.0.1:8787 (RELAY=… for another), from the repository root; for account.mjs and console.mjs
# it must trust a stand-in sub3:
#   (cd crates/webacp-relay && npx wrangler dev --port 8787 --var GITHUB_REPO:local/webacp --var SUB3:http://127.0.0.1:8799 \
#      --var SUB3_PRODUCT:webacp/test --var TRIAL_MS:45000 --var ACCESS_TTL_MS:500)
node tests/e2e/demo.mjs    <webacp> <folder> ../tests/e2e/fake-agent.mjs   # pair, chat, history, coaching (about 6 min)
node tests/e2e/account.mjs <webacp> <folder> ../tests/e2e/fake-agent.mjs   # wallet sign-in, free week, membership
node tests/e2e/console.mjs <webacp> <folder> ../tests/e2e                  # the console: sign in, install, keys, terminal
node tests/e2e/voice.mjs   <webacp> <folder> ../tests/e2e/fake-agent.mjs   # no speech on the computer: the browser's voice, recordings to the agent, nothing downloaded
node tests/e2e/voice-device.mjs <webacp> <folder> ../tests/e2e/fake-agent.mjs <speech-models>   # speech on the computer: heard there, replies streamed while written
node tests/e2e/files.mjs  <webacp> <folder>                                # the file viewer /f/: pictures, audio and video seeking, PDFs, text, web pages on the preview origin, refusals; widgets; the demo with no eval
```

`account.mjs` and `console.mjs` sign with Foundry's `cast`.

