# Changelog

What changed in each release of webacp (the `webacp` command, the relay and the webacp.dev site). The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [Semantic Versioning](https://semver.org/) loosely while the major version is 0. Protocol details are in `docs/PROTOCOL.md`; design decisions in `docs/DESIGN.md`.

## [Unreleased]

### Added
- Calls end a turn early when its words sound finished: at 30% of the chosen pause for a plain question, at 50% for a finished sentence (end of speech to first reply audio 2.0 s → 0.86 s on the bench). While someone talks, the words heard so far go to the page (`_webacp/voice/partial`).
- Dictation: `_webacp/voice/call {dictate: true}` gives the words back as text (`heard {dictated: true}`) and never prompts the agent; devices list `voice-dictate` in `_webacp/info.features`. The demo's microphone dictates into the message box; voice messages moved beside the paperclip (desktop) and into the + sheet (phones).
- Audio on a connection with no call is answered with `_webacp/voice/ended` (at most every 2 s), so a page still in a call after webacp restarted calls again.
- The site can be added to a phone's home screen (web manifest, icons).
- **Context inspector**: see what the model was given in a conversation besides your words and its replies (the agent's system prompt, tool definitions, skills, instruction files, memory, MCP servers' instructions, what the app and webacp add, what tools brought back), each item with who wrote it. For Claude Code the device rebuilds every request from Claude Code's own record and checks it against the digest Claude Code keeps; for Codex it reads Codex's own record; for other agents it shows only what passed through webacp, and says so. Fixed rules flag hidden characters, text posing as the system, requests to keep things from you, orders to drop instructions, fetch-and-run commands and tools that claim every request. New `_webacp/context` and `_webacp/context/item` (`context` in `_webacp/info.features`, `docs/PROTOCOL.md` §3.16); a page that may not manage the computer gets authors, names and sizes, not the text of what the agent and your own files added. In the demo: the scan button in the header.
- **Standing sources of a context, and what you have looked at**: each skill, instruction file, MCP server's instructions and tools, and the app's own instructions and tools is listed with a fingerprint of what the model was given. Mark them as looked at (on webacp.dev or with `webacp context --review`; an app's page cannot); from then on the inspector says which are new or have changed, shows a changed one against what you looked at, and the demo's inspector button counts them after each turn. New `_webacp/context/sources`, `context/source`, `context/review`.
- A page that may manage the computer can inspect any app's conversations (`_webacp/context/apps`, `app` in the context methods): an app's page cannot be the witness of its own context. GenUI apps show a summary of the conversation's context in Settings and lead to webacp.dev for the rest.
- **In the conversation itself, where the model was given something the chat does not show**: a quiet line under the message it came with says how many things, by whom, how large, and whether a rule found something in them; before the first message, everything the conversation started with (the system prompt, the tools, skills, instruction files). It opens the inspector on exactly those items. In the demo and in GenUI apps (`_webacp/context/seams`).
- The context inspector looks for words in everything the model was given (`_webacp/context/search`) and keeps the whole account as a file: a Markdown document with every text in the order the model read it, how far to trust it and each source's fingerprint, or the same as JSON (`texts` in `_webacp/context`).
- **Go on without what is installed**: found something in a conversation's context you do not want there? The inspector offers to go on in a new session where the agent starts without anything installed for it on the computer: no instruction files, skills, plugins, hooks or MCP servers. It is handed the conversation so far, and nothing on the computer is changed (`bare` in `_meta.webacp` of `session/new`; Claude Code today, `bare_meta` for an agent of your own in `config.toml`).
- GenUI apps: the context summary (Settings, or a line in the conversation) looks for words in the texts the page may read, keeps the account as a file (saying what it leaves out), and offers to go on without what is installed.
- The context of a **Grok Build** conversation is read from Grok's own session folder: its system prompt, its tools, the instruction files it read and the reminders it writes itself.
- Long Claude Code conversations are checked against Claude Code's own digest too: once it had summed up a conversation's history, every later request used to show as "not proven to be what was sent". (Claude Code writes some messages down in another shape than it sends them; the hash says which one went out.)
- A finding in a source you have looked at no longer asks for a look in every conversation: once you open a skill, instruction file or MCP server's text and mark it as looked at, what the rules found in it is still shown, quietly, and stops counting as "to look at" until that text changes. "Mark all as looked at" leaves out the sources a rule found something in (`left` in the answer of `_webacp/context/review`) and says so: those are marked one by one, where the finding is shown.
- **Subagents in the context inspector** (Claude Code): what a subagent reads (files, web pages, command output) never comes back to the conversation, only its report does, so each subagent the model started is listed with an account of its own: checked against Claude Code's digest like the conversation's, with who wrote each part, what the rules found, its standing sources, search and a copy to keep (`subagents` in `_webacp/context`, `subagent` in the context methods). Its task is the model's own words, known by the call that started it. A subagent type installed on the computer (yours, a project's, a plugin's) has its own instructions told apart from Claude Code's and listed as a standing source, with the file they come from. An app's page reads only the task of a subagent's account; GenUI apps list the subagents in their summary too. In the chat, the tool call that started a subagent says under it how much that subagent was given and whether there is something to look at, and opens its account.
- The context of a **pi** conversation is read from pi's own session file: its system prompt by section, its tools, the skills it lists, and what the model counted.
- The device writes down what it gives the agent itself and the record does not hold (the app folder's rules in front of the first prompt, a conversation handed over, its words in a call or a scheduled run, what its MCP server offered): `.webacp/context/<session>.jsonl` in the app's folder.
- GenUI: an app can work in a project of the person's instead of a folder of its own (`chat.folder: "project"`: the page asks which one, and starts nothing before that), diffs are shown line by line in color, and a new example, **Readback**, asks you five questions about the change in your project before you merge it.

### Changed
- The official relay: a computer that is only paired gets a free week too (from when it first came to the relay; computers from before, from now), then a page is told to sign the computer in (`webacp login`) and become a member (`4005`, `upgrade_required: sign_in:`). A computer's week does not start again by signing in, with any wallet. Self-hosted relays without `SUB3_PRODUCT` gate nothing. The payment link in `_webacp/closed` is no longer cut short at 120 bytes (it lost the wallet it was for).
- Phones: the voice call is a full-screen view (an orb following both voices, live captions, mute / end / show the conversation), settings a bottom sheet; the call keeps the screen on and comes back after the microphone stops, a reconnect or a webacp restart.
- Phones: agents, conversation actions and settings are sheets and full-screen lists; no keyboard hints on touch; 44 px touch targets; tables scroll instead of breaking words; long messages fold; pairing leads with scanning the QR code.
- A reply's first synthesis batch is its first piece alone: first sound for Japanese, Korean, Russian and French 850 → 450 ms.
- A reply read again replays the audio of its first reading (kept as it streamed, nothing waits for it): sentence batching keeps its smooth joins and a re-read sounds the same. The kept audio is bounded (64 MiB, least recently used first, 16 MiB a reply); without it the text is synthesized again.
- Permissions answered aloud during a call: never a lasting one ("always allow" needs a tap), and not words the agent itself just said (its echo).
- GenUI (genui/): voice calls are full screen on phones (an orb that follows both voices, live captions of what you say and the sentence being spoken, mute / one main action / hang up; folds to read the conversation and says when the agent put something new in it), a bar with captions on wide screens; permissions answered on the call screen or aloud (never "always", never the agent's own echo); dictation into the message box (voice-dictate); calls survive a locked phone, webacp restarting and a dropped connection; menus and dialogs are bottom sheets on phones; ⌘K / ⌘⇧O / ⌘⇧S / '/' shortcuts; second visits load from cache (_headers caches /app/assets/* a year).
- Calls: a few words the recognizer says were mostly music or another sound (it now tags each clip) are not a turn, nor is a lone "um" or "嗯" unless the agent just asked a question: a song through the speakers no longer prompts the agent. Longer speech over music still does, and so does a short yes or no when the agent asked or waits for a permission (a real "可以" in a room with a sound in it is tagged as music too).

### Fixed
- **webacp.dev shows widgets, web pages and 3D models again**: its preview origin sent two content security policies, and one of them (`frame-ancestors 'none'`, since 2026-12-16) let nobody frame it, in any browser. Each path now gets one, and the build stops when it does not.
- The file viewer shows web pages and SVG in Safari, which did not ask the service worker for them; links to other pages of the same folder open again (in Safari, which cannot follow them there, the page says so).
- GenUI on an iPhone: the sheet to choose a project or folder was 44 px tall, so nothing could be chosen. After sending, the keyboard goes instead of covering the answer.
- GenUI in Safari and Firefox: a widget with an endless loop freezes the page there, and froze it again each time the conversation was opened. Now it waits for a click the next time.
- The site's demo: opened, "Goals & proposals" in the sidebar lost its arrow and broke over two lines.
- A GenUI page open while webacp starts no longer ends at "End-to-end encryption failed" for good: webacp is at the relay some seconds before it can answer (it reads the login shell's environment first), and a page that got no answer in 10 seconds took that for a failed encryption. It is a lost connection now, tried again by itself; a wrong answer or a refusal still ends it, and nothing is ever sent in plaintext.
- GenUI: a link to a line of a file (`src/a.ts:12`) opens the file, with that line marked, and goes to it. It said there is no such file, below the end of the screen.
- The site's demo, back after the network went in the middle of a reply, completes the conversation from the computer's record (webacp 0.11 on, `_webacp/attach`): what was on its way when the network went used to be missing for good. It shows the agent at work until its turn ends, and messages that waited go out. While the connection is away the page says only what is so: a cut reply reads “Reconnecting…” instead of looking finished, a permission card stays and can be answered once it is back (it used to say “You chose Cancelled”), and the header no longer says “Not encrypted”. What only the page has (recordings, charts, notices) stays where it was. In GenUI, the network going again while the page is coming back no longer says the agent has ended.
- A connection that drops no longer loses what had already reached the page: messages still being decrypted when the socket closed were thrown away, and nobody sends them again (a piece of a reply missing after a reconnect, or a finished turn taken for a failed one). In the site's demo and GenUI.
- "Become a member" (GenUI and the demo) opened sub3 saying the link names no product or item: the relay's upgrade link now names the membership tier (`pro`, `SUB3_ITEM` to change it) and the account it is for.
- After paying for WebACP's membership, the page still said the free week had ended until it was reloaded, and the relay went on refusing for up to 5 minutes: the relay now asks sub3 again after 30 s for someone who is not a member, and GenUI and the demo ask again when the page is back in front (and GenUI every 20 s), then connect to the computer.
- Calls: talking while the agent waits for a permission no longer cancels its turn; the words wait, as while it works with a tool. When webacp cuts a turn short, or a turn ends with permission requests still open, it answers them `cancelled` and closes their cards on every page (`_webacp/answered` with `from: null`).
- Calls: speech too soft to cut in, heard over the agent's voice, is no longer lost: when it ends its words are heard, and if they are the person's (not the agent's own, not a sound, not a lone "嗯") the agent stops and they are the next turn.
- Calls: "等一下", "先别说了", "wait", "hold on" said with music on in the room stop the agent again: the recognizer tagged them as music too and they were taken for it, or for the agent's own words when they shared a few characters with its reply. The agent's own "请等一下" coming back from the speaker still does not stop it.
- Calls: a permission request that reaches webacp just after a call cut the turn (it was already on its way) is answered `cancelled` too; the turn no longer hangs on it, holding back everything said after.
- On Windows, a scheduled task's run and the memory upkeep refuse a path that goes up (`data/../x`) by its text, as on macOS and Linux. It was worked out before it was looked at; one that led out of the folder was refused then too.

## [0.11.0] - 2026-12-17

Includes all protocol, GenUI, security, and performance work previously staged under Unreleased, plus voice call, streaming TTS, keyboard guard, document preview, and zero-signup onboarding improvements:

### Added (Voice, Files & UX)
- **Full-duplex voice call hardening**:
  - Inter-sentence gaps (< 500 ms) keep the echo floor hot without resetting the grace window, onset learning is capped (`0.22`), ducked playback scales effective echo thresholds, and `pcm-worklet.js` applies a 4th-order 7 kHz Butterworth anti-aliasing low-pass filter at hardware sample rates.
  - Two-phase `smartBarge` (`pause` → `resume` on coughs/backchannels, `interrupt`/`session/cancel` on sustained or substantive speech) with Web Audio `suspend()`/`resume()` in `DeviceVoice`.
  - Early `WakeProbe` at `640 ms` (`480 ms` silence window) with ducking during wake capture, `promote_wake_to_turn()` keeping continuous post-wake speech, and expanded `matchWakeWord` supporting multi-greeting stripping, primary words of multi-word agent names, space/hyphen tolerances, edit-distance-1 typos on ≥6-char Latin words, and Chinese homophones.
  - Read-only (`read`) `allow_once` auto-approval and `attention` chime during unmuted voice calls.
- **Streaming TTS acoustic continuity (`webacp-speech`)**:
  - Disables aggressive 8-CJK-char comma splits on frame-streaming engines (`moss`, `canto`, `pocket`).
  - Coalesces compatible queued sentences up to 420 chars per synthesis batch, varies deterministic sampling seeds across batches (`set_take`), inserts 140 ms inter-batch breath pauses, applies 6 ms / 8 ms raised-cosine de-click fades, matches inter-batch voiced RMS loudness, and locks mixed-script replies to a multilingual speaker when available.
- **Unified side-by-side PDF/Office previews & `@` workspace attachments**:
  - Clicking agent-referenced PDF and Office documents opens them directly in `AttachmentPreview` (modal or docked split pane) via `_webacp/file/extract` and chunked `_webacp/file/read`.
  - `Files.attachWorkspaceFile` preserves `workspacePath` and previews/extracts PDF and Office files cleanly without redundant uploads.
  - Standalone `/f/` links also extract and render Office documents via `_webacp/file/extract`.
- **Zero-signup CLI onboarding**: Removed blocking first-run wallet login prompts from `webacp pair` and `webacp up`; pairing works without an account while `webacp login` remains optional for multi-browser sync.

### Fixed (Keyboard & Documentation)
- **Strict keyboard shortcut guards**: `VoiceBar` (`Space`, `M`, `Escape`) now checks modifier keys, `isComposing`, `composedPath()` + `activeElement`, modals (`aria-modal="true"`), editable controls, `.terminal`/`.xterm`, `.doc-pane`, popovers, and forms; `TerminalDrawer` focuses on pointer down, and overlays (`FolderPicker`, `ShareTree`, `Composer` sheet, `VoiceBar` popover) set `aria-modal="true"` and stop `Escape` propagation.
- Updated `README.md`, `README_zh.md`, `docs/USAGE.md`, `docs/PROTOCOL.md`, `docs/PROTOCOL.en.md`, `SECURITY.md`, `scripts/install.{sh,ps1}`, and `/llms.txt` to point to `webacp.dev/app`, document 0.11.0 APIs, and reflect zero-signup pairing.

**Device changes that came in with GenUI (`genui/`) on 2026-12-15:**

### Added
- Devices advertise `workspace-write-if-unchanged` for conditional `_webacp/workspace/write` requests. The demo uses `ifSha256` to bind each proposal decision to the text the person reviewed. A conflict refreshes the document for a new decision.
- Scheduled tasks: an app registers tasks (`_webacp/tasks`, `tasks/put`, `tasks/remove`, `tasks/run`, `tasks/seen`). When a task is due, the computer starts an agent in the app's folder, even with no page open. Unattended runs may change only files in the app's folder, and every run is recorded as a conversation (PROTOCOL §3.14).
- Push from the computer: the result of a task reaches a page that was closed (PROTOCOL §3.15).
- Program keys: someone signed in to an app can make a key in the page so that a program of theirs (with no browser) connects to their computer as that app and account (PROTOCOL §2.10).
- Several terminals on one agent: pages of the same app share one agent process, so a conversation goes on from a computer to a phone. Pages can attach to a running agent, see whose turn it is, queue prompts on the device and answer requests from any page (PROTOCOL §3.13).
- Voice calls: the page sends a stream of sound, and the computer listens, decides when the person has finished and answers aloud (PROTOCOL §3.8.1).
- GenUI, a page runtime built on the protocol, is now maintained in this repository under `genui/`.

### Changed
- GenUI opens a recorded conversation in one update. Long recordings start with the most recent turns. Scrolling up or choosing Show earlier reveals the rest.
- GenUI keeps Stop available when drafting a follow-up. A voice call shows live input, retry and mute controls, the one-time permission behavior, and an option to end the call and type.
- A long chain of continued sessions is grouped using an index. Tool updates during a replay also use an index, and GenUI no longer scans the rest of the transcript for each unfinished call. The demo and GenUI share speech text processing and WAV encoding.
- **Breaking: every page must encrypt end to end.** The device refuses pages that do not: their requests get `-32004` with a reason (PROTOCOL §2.5). The owner of a computer can allow pages in the clear for developing a page on it (`allow_unencrypted_pages = true` in `config.toml`; `webacp up` warns at every start while it is on). `require_e2e` is no longer a setting: `true` changes nothing, and `false` no longer turns encryption off (`webacp up` says so). App backends encrypt as pages do (§2.6). The browser client (`clients/ts`), webacp.dev, GenUI (`agent.e2e` can no longer be `false`), the minimal example and the end-to-end scripts all encrypt; a computer paired before pages kept its key must be paired again. Devices of 0.10.4 and earlier still take pages in the clear.
- **Breaking: a new pairing check.** The six digits are now made by commit, then reveal: the page sends a commitment to a secret nonce with `POST /v1/pair` (`commit`), the device answers with its key and a nonce of its own (`POST /v1/pair/nonce`, new), the page reveals its nonce (`POST /v1/pair/reveal`, new), and both show SHA-256 over the origin, both keys and both nonces before the person approves (`webacp pair` shows the digits and asks whether the page shows the same; the page's status says `check` meanwhile). New devices and new pages speak only this check: a device refuses a page without it (the page reads `reason: "page_outdated"`), and through a current relay a device of 0.10.4 cannot approve a page that has it (the relay tells the device to update; the page reads `reason: "device_outdated"`), instead of either side showing a code that cannot match. Old pages with old devices pair as before (PROTOCOL §2.2).
- webacp.dev and GenUI run one browser client, `clients/ts/` (shared source, not a package). On webacp.dev this brings GenUI's stricter connection: once encrypted, plaintext that is not the relay's own notice is ignored; a failed encryption closes with 4095, no longer 4005 (the relay's code for "upgrade required"); a message over 24 MiB is refused before it is sent; a request the page answers with nothing gets `null` as its result; the browser's label also names Opera, ChromeOS and Chrome or Firefox on iOS.
- webacp.dev's wallet sign-in, QR invitations and file service worker now share GenUI's code too (`clients/ts/sub3.ts`, `clients/ts/invitation.ts`, `web/src/lib/files/sw-core.ts`). Signing in checks sub3's session token itself (signature, issuer, this site as its audience) and gives up after 15 minutes; the address is kept in lowercase. A scanned invitation keeps its relay only when it is a bare `ws(s)://` origin. The QR scanner reads codes shown in a terminal and photos better, and reads version-23 codes (jsQR's table is corrected as on GenUI). The file viewer finds the page that opened a file by asking every window at once, and a window that does not answer no longer stops it with an error.
- `webacp up` connects to the relay at once (about 1.1 s sooner here) and reads the login shell's environment meanwhile; pages are served once both are done. `webacp status` and `webacp agents` use the running device's `PATH` instead of reading the login shell again (about 1 s each), and read it only when nothing is running.
- The close codes and error codes have one home, `webacp_proto::codes`, mirrored for pages in `clients/ts/codes.ts` and checked against the protocol's tables. PROTOCOL §2.4 now lists 4000 and 4005, and the page-local 4095 and 4096.
- webacp.dev is lighter and faster. A long reply no longer slows the page as it streams in: the page draws it at most once a frame and redraws only its last block or two (a 20 KB reply took 7.8 s of the main thread, now 0.7 s). KaTeX loads the first time a message may have math, and the terminal on /console loads when it opens: the first load of /demo is 220 KB of JavaScript (gzip), down from 369 KB, and of /console 56 KB, down from 122 KB. Encrypted frames, file parts and audio are decoded with the browser's own base64 where it has one.

### Fixed
- Switching computers in GenUI stops recording, leaves queued prompts behind and opens a new conversation. A reset also drops a voice message still being prepared. Stopping playback cancels late synthesis results and errors.
- In the demo, closing a camera request releases the stream even if permission arrives later. Repeated clicks start one request. Transcript saves now wait for the storage transaction to finish.
- Account channels check revocations even if an older grant is still on disk. A damaged revocation file blocks sign-in, repeated revocations keep the longer deadline, and a concurrent registration cannot undo a global revocation.
- The demo can reopen history without a local transcript. Late page reads stop when the device or conversation changes. Equal timestamps, continued sessions and forgotten entries merge consistently across tabs within the history limits. A full history cache no longer prevents a prompt from going out.
- Switching computers cancels pending title lookups. A late microphone grant is released after cancellation, a failed call leaves permissions unanswered, and a lost connection clears recording and playback.
- Rapid title edits stay in order. GenUI waits for a pending rename before sending more edits to a device with unknown support. Matching conversation revisions retain their task badge.
- A delayed task update keeps an already viewed result marked as read. The minimal example waits for the pairing transaction to commit before reporting success.
- Concurrent first runs share one npm version lookup. When the login shell is unavailable, Node version directories sort numerically. The Unix installer cleans up before pairing and treats brackets in service paths literally.
- The relay checks the body limit before copying a chunk. The speech engine applies silence trimming to the last MOSS audio batch too.
- The demo shows proposal text before a decision, preserves status lines in the document body and keeps closed proposals as summaries. A temporary listing failure keeps the previous sidebar visible. The settings dialog keeps keyboard focus until it closes.
- The demo loads the conversation renderer, scanner, settings and tools on demand. Pairing shows the remaining time and offers a manual copy fallback. Leaving the page releases its polling, subscriptions and media streams, even when the browser grants permission late.
- Switching computers or relays keeps drafts, queued attachments and restored transcripts on their original side of the switch. Overlapping sidebar refreshes share the same reads. The demo checks the proposal text again before saving a decision.
- Oversized encrypted replies now report the request ID without breaking the next frame. Clients reject oversized UTF-8 messages before sealing and settle pending requests on write failure.
- Pairing stops on cancellation, expiry or persistent polling errors. The minimal example closes connections on Forget, handles long messages and queues permission requests.
- The demo limits concurrent folder reads and reuses unchanged files. The device bounds page input and agent pipes, limits combined attachments and resets reconnect delays after stable connections.
- A slow connection to the relay no longer holds everything up in one queue. Each page waits in a queue of its own and the pages take turns, so one page receiving a lot (or one large message) does not delay the others; what waits for a page in the connection counts toward its 64 MB, past which it is let go (`_webacp/detached`), as when it reads too slowly itself.
- The first run of Claude Code, Codex or CodeBuddy Code no longer fails when two runs start at once (a page's session beside the memory upkeep, or two conversations). The agent is installed once before it starts, instead of two `npx` runs unpacking the same package into one folder and breaking each other.
- Parakeet's audio features are now computed the same way sherpa-onnx computes them.
- On webacp.dev, a `file:///C:/…` link in a reply opens `C:/…` on the computer (it asked for `/C:/…`).

### Security
- The demo waits for an explicit answer to permission requests, including in voice conversations. Typing in a field, holding down a number key or using a modal no longer selects a permission. Cards close when another page answers.
- Concurrent device sign-ins and permission changes use a lock and atomic updates for the local account files. When a page exceeds the incoming queue limit, the device discards its remaining queued work.
- A running device rechecks local pairings independently of relay notifications. Pairing updates are serialized across processes and replaced atomically.
- Browser clients validate pairing codes and relay addresses before showing shell commands. Debug logs omit voice transcripts and raw agent output.
- **The pairing check gives a relay in the middle one guess.** The check code of 0.10.4 and earlier (SHA-256 of the two keys) let a relay that swapped both keys search for keys until both sides showed the same six digits (measured 1.6 to 114 seconds), and then read and write everything. With commit, then reveal, the relay must fix its nonce towards each side before it sees the other side's, so the codes match with probability 10⁻⁶ per pairing (PROTOCOL §2.2).
- **Pages that do not encrypt are refused.** The device can only take the relay's word for which key connected, so the operator of a relay could impersonate any page that did not encrypt (PROTOCOL §2.5).
- **A page can no longer change how an agent is set up on the computer.** Only a conversation's ACP methods reach the agent (`initialize`, `authenticate`, `session/new|load|resume|fork|prompt|cancel|set_mode|set_model|set_config_option|close`); others get `-32001`. Before this fix, Claude Code's adapter took from a page `session/options` (a session started with any `_meta`: hooks, `env`, settings files, plugins), `session/list` and `_session/read` (every session of every project on the computer) and `logout`. `providers/set` and `providers/disable`, which send the conversations to another server with any headers, are taken only from the management page. A prompt (or a scheduled task's) that starts with `/plugin`, `/marketplace`, `/mcp`, `/hooks`, `/permissions`, `/config`, `/add-dir`, `/login`, `/remote-control` and similar setup commands is refused: the adapter ran `/plugin install` and `/plugin marketplace add` itself with no question, and a plugin's hooks and MCP servers then ran commands in every later session. `initialize`'s `_meta` no longer reaches the agent, and the agent is asked for ACP version 1, whose methods the device checks (PROTOCOL §6).
- Unattended task runs refuse any path that goes up (`..`) by checking the path's text, on Windows too. Before this fix, `data/../notes.md` passed the check on Windows, although the path still had to resolve inside the app's folder.
- A relay can no longer downgrade an encrypted page to plaintext. When an encrypted message does not decrypt, the computer now ends the connection itself, together with any account sign-in on it. Before this fix it only dropped the encryption and asked the relay to close, so a relay that kept the connection could go on in plaintext as the owner's page. A paired key that has encrypted once is now accepted only encrypted, on any connection (PROTOCOL §2.5).
- A page can no longer pass `_meta` settings to the agent when it starts or configures a session. Only the device's own `_meta.webacp` is kept. Before this fix, Claude Code's `_meta.claudeCode.options` (MCP servers, hooks, `env`) reached the agent, so a paired page could run any command without a prompt. `additionalDirectories` must lie inside the shared folders, like `cwd` (PROTOCOL §6).
- More files that hold secrets are refused to pages: tokens of `gh`, `gcloud`, Claude Code, cargo and Solana; keychains; browsers' cookies and saved logins; Ethereum keystores; shell histories. The check now looks at the whole path and also covers files attached to page tool calls (`x-webacp-file`). Before this fix, those attachments could carry `.env` files or webacp's own settings (PROTOCOL §3.12).
- Every check of whether a path is inside a folder now follows links. Before this fix, the memory upkeep checked only the path's text, so a link in `memory/` that pointed outside the app's folder passed.
- webacp.dev: a pairing whose approval comes without the computer's key (or with a key that is not the computer's) is refused with a message. Before, a relay that left the key out got a pairing that ran unencrypted and showed no check code.
- webacp.dev: the relay in a `#join=…&relay=…` link (or a scanned QR code) is used for that one computer only, after the page shows its host and asks. Before, such a link silently made it the page's relay (and the console's), so sign-ins and every other computer's traffic went there.
- preview.webacp.dev: a meta refresh is taken out of every type a browser shows as a document (XHTML, XML, `text/html` with a charset), not only `text/html` and SVG; SVG links by `xlink:href`, and animations that change a link, can no longer move the frame to another site; XML that does not parse is shown as text.
- GenUI: `widget.html` boots only in a sandboxed frame and only for an init message from the app's own origin. Before, any website could frame it without `sandbox`, supply the nonce in the URL, and run its HTML on the app's origin (its storage, its pairing key). The build also writes `_headers` with `frame-ancestors 'self'` for the app and the widget host.
- The minimal example (`examples/minimal`) refuses a pairing without the device key, drops plaintext frames other than the relay's notices once encrypted, and escapes the names it puts in the page.

## [0.10.4] - 2026-12-15

### Added
- Files that the agent names in a reply open from the conversation.

## [0.10.3] - 2026-12-13

### Fixed
- A reply read aloud a second time sounds the same as the first time.
- The MOSS voice no longer keeps talking after the end of the text.

## [0.10.2] - 2026-12-12

### Changed
- Speech installs show their progress (the page checks every two seconds while one is running), including installs the service started by itself.
- Languages install side by side: each model is downloaded once, and other languages can be installed meanwhile.
- The computer's first two languages are installed automatically.

## [0.10.1] - 2026-12-12

### Added
- Voice settings in their own window: the voice for each language, a sample to listen to, and installs with progress.

### Changed
- The browser no longer downloads speech models. With speech on the computer the page uses it; without, the browser's own voice reads replies and voice messages go to the agent as recordings.
- The background service installs speech for the computer's language unless `[speech] auto = false`.
- The reply to a voice message is read aloud while it is being written.
- Conversation titles come from what the person said.

## [0.10.0] - 2026-12-12

### Added
- Speech on the computer: a separate `webacp-speech` program (ONNX Runtime on the CPU) that webacp starts, installs languages for and streams voices from, one sentence at a time.
- Recognition with Parakeet TDT v3 (European languages) and SenseVoice (Chinese, Cantonese, Japanese, Korean).
- Voices: Pocket TTS (English, German, Spanish, Portuguese), Supertonic 3 (French for now, Russian, Japanese, Korean), MOSS-TTS-Nano (Mandarin) and canto-tts-nano (Cantonese). Models are served from models.webacp.dev with their licenses.
- `webacp speech` to list, add and remove languages and pick voices.
- Web pages and widgets are shown on a separate origin, preview.webacp.dev, so every page of webacp.dev runs only its own scripts.

### Changed
- A sentence in another installed language is read in that language's voice.
- Linux speech builds need glibc 2.38 (Ubuntu 24.04, Debian 13, Fedora 39 or newer). There is no speech build for Intel Macs.

## [0.9.0] - 2026-12-10

### Added
- `_webacp/file/read` reads parts of any file, up to 1 MiB at a time (`offset`, `length`), and reports when the file has changed.
- The file viewer at webacp.dev/f/ shows pictures, audio and video (seekable), PDFs and text through the encrypted connection. A viewer link opens only in browsers that are paired with that computer or signed in with the same wallet.

### Security
- Files that hold passwords or keys (`.env`, SSH and GPG keys, cloud credentials, private keys, `.git/`, webacp's own settings) are never sent, even from a shared folder.
- Nothing in a file runs on the site: HTML and SVG are shown as text, and every answer is sandboxed.
- Every page has security headers, and the home page, the viewer and the console run only the site's own scripts.

## [0.8.0] - 2026-12-10

### Added
- `_webacp/workspace/write`: an app writes a text file in its own folder.

### Removed
- The built-in goal loop. Apps now bring their own rules and upkeep through `_webacp/workspace/setup`, and the demo brings the goal loop that way.
- `_webacp/goals`, `_webacp/proposals` and `_webacp/proposals/answer`.

## [0.7.0] - 2026-12-10

### Added
- From the console, Check (does the agent start?) and Try it (one short message) for every agent, and how each agent is signed in.

### Changed
- The demo and the console are pages of webacp.dev again.

### Removed
- Speech left the core: webacp no longer reads aloud, transcribes or downloads speech models. A recording that the page could not transcribe is saved for the agent. (Speech came back as a separate program in 0.10.0.)

## [0.6.0] - 2026-12-10

### Added
- A terminal on the computer (its own shell), opened from the console.
- Sign-in for OpenCode (with OpenAI's device code) and goose (with Claude Code's sign-in) from the console.

### Changed
- The console moved to webacp.dev/console, and webacp.dev is the site allowed to manage a computer by default.

### Removed
- Cursor is no longer a built-in agent.

## [0.5.1] - 2026-12-10

### Fixed
- A login started from the console no longer opens a browser on the computer.

## [0.5.0] - 2026-12-10

### Added
- Manage your computers from the console: install agents, sign them in, set their API keys (which stay on the computer) and restart webacp. Only the console's origin may do this (`manage_origins`), and the connection is end-to-end encrypted.
- Agents in `config.toml` may declare how they are installed, signed in, checked and given keys.

### Security
- Every management action is logged in `manage.log` and announced on the desktop.

## [0.4.0] - 2026-12-10

### Added
- `webacp login` / `logout` with a wallet (sub3). A page signed in with the same wallet finds the computer and connects without a pairing code, but only with the owner's signature for that site and that browser key (valid 30 days), which the computer checks.
- The browsers let in this way are listed (`webacp apps`) and can be revoked (`webacp revoke`). A desktop notice appears for each new one.
- A computer that is signed in is free for 7 days and then needs a webacp/pro membership. Computers that only pair are unchanged.

## [0.3.13] - 2026-12-10

### Added
- `_webacp/workspace/setup`: an app supplies its own rules, starting files and upkeep for its folder.
- `_webacp/workspace/files` lists what is in the app's folder.
- Every session of an app is recorded in its folder, so a conversation can be opened on another device and continued by another agent.

### Changed
- Starting webacp no longer installs the speech environment, and speaker separation is off unless `[speech] diarization = true`.

### Fixed
- `install.ps1`: a missing scheduled task no longer ends the script before pairing.

## [0.3.12] - 2026-12-09

### Changed
- Plain English is read with an American voice, and mixed Chinese and English with a bilingual one.

## [0.3.11] - 2026-12-09

### Fixed
- Speech is never silent: if a local voice fails, the system voice reads instead, and the speech helper survives errors.

## [0.3.10] - 2026-12-09

### Added
- MeloTTS voices for Chinese and English.
- Voice mode keeps listening after sending, and the person can talk over the agent to interrupt it.

## [0.3.9] - 2026-12-09

### Changed
- Local speech uses all CPU cores.

## [0.3.8] - 2026-12-09

### Changed
- Local speech gets its own private Python environment, so nothing needs to be installed with pip by hand.

## [0.3.7] - 2026-12-09

### Added
- Local speech with sherpa-onnx: voices, transcription (SenseVoice) and speaker separation, with models downloaded on first use.
- A page can read a file the agent names inside the shared folders. The demo shows pictures and text and offers other files for download.
- Agents can name conversations, and the page sends a notice when a conversation needs the person.
- One conversation per browser tab, with one shared list between tabs.
- Guidance for installing an agent that the computer does not have.
- `max_agents = 0` removes the limit on running agents.

### Fixed
- Relay sockets, and folders jumping place in the picker.

## [0.3.6] - 2026-12-08

### Added
- Several conversations at once, made ready before the person writes.

## [0.3.5] - 2026-12-08

### Changed
- Every session of an app knows where the app's data goes.

## [0.3.4] - 2026-12-08

### Changed
- webacp installs agents published on npm by itself and keeps them up to date, so sessions start at once instead of waiting for `npx`.

## [0.3.3] - 2026-12-07

### Added
- CodeBuddy Code and DeepSeek Harness as built-in agents.

### Changed
- An agent starts in the folder the page will work in.

## [0.3.2] - 2026-12-07

### Added
- The goal loop profiles each goal's problem (its kind, feedback cycle, who does what) before planning it.

## [0.3.1] - 2026-12-07

### Changed
- The goal loop's guide grows by proposals from real use, and approvals are unambiguous: what the person states is written down at once, and anything else is a proposal.

## [0.3.0] - 2026-12-07

### Added
- The goal loop: goals, business documents, evidence and proposals, shown in the demo.

## [0.2.0] - 2026-12-07

### Added
- App folders: each web app's own data folder on the computer.
- Conversations are handed across agents, so switching agents keeps the conversation.
- Each app keeps its own memory.

## [0.1.7] - 2026-12-07

### Added
- A page tool argument marked `"x-webacp-file": true` takes a file path from the agent, and the computer hands the page the file (inside the shared folders, up to 16 MB).
- 3D models made with forma, shown in the page.

## [0.1.6] - 2026-12-07

### Fixed
- Agents are found even when the login shell is slow to start: it gets more time and a second try, with the usual install locations as a fallback.

## [0.1.5] - 2026-12-07

### Fixed
- Updates go through the proxy set in the login shell, so they no longer stall silently where GitHub is reachable only through a proxy. An update times out after ten minutes and is retried later.

## [0.1.4] - 2026-12-07

### Added
- A folder tree in the folder picker, and a design kit for widgets.
- Charts, diagrams and graphs with sliders, written in the message.
- Conversations are kept across reloads.

### Changed
- Faster voice: the computer transcribes voice messages with a resident local model, and synthesizers stay loaded.
- Switching conversations shows the saved copy at once.

## [0.1.3] - 2026-12-07

### Fixed
- The launchd service restarts reliably on macOS.

## [0.1.2] - 2026-12-07

### Added
- webacp updates itself (checksum verified) from GitHub releases, and `webacp update` updates it now.
- Pages can browse, create and share folders (`lock_roots` turns this off).
- `webacp link` shows a QR code that an app scans to pair.
- The page reconnects by itself and gets its agent back.

## [0.1.1] - 2026-12-07

### Added
- Voice messages and replies read aloud.
- Messages queue while the agent works, and earlier prompts can be recalled.
- Agents can act in the page through page tools.
- Pairing by QR code, and choosing the model and effort.

### Changed
- The demo became a full chat interface designed for phones first.

## [0.1.0] - 2026-12-07

### Added
- First release: the `webacp` command, the relay on Cloudflare (Worker and Durable Objects) and the demo. Pairing, signed connections, revocation, end-to-end encryption and a background service.
- The installers are served from webacp.dev: `curl -fsSL "https://webacp.dev/install.sh?pair=<code>" | sh` and `install.ps1` for Windows.

[Unreleased]: https://github.com/atshelchin/webacp/compare/v0.11.0...HEAD
[0.11.0]: https://github.com/atshelchin/webacp/compare/v0.10.4...v0.11.0
[0.10.4]: https://github.com/atshelchin/webacp/compare/v0.10.3...v0.10.4
[0.10.3]: https://github.com/atshelchin/webacp/compare/v0.10.2...v0.10.3
[0.10.2]: https://github.com/atshelchin/webacp/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/atshelchin/webacp/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/atshelchin/webacp/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/atshelchin/webacp/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/atshelchin/webacp/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/atshelchin/webacp/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/atshelchin/webacp/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/atshelchin/webacp/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/atshelchin/webacp/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/atshelchin/webacp/compare/v0.3.13...v0.4.0
[0.3.13]: https://github.com/atshelchin/webacp/compare/v0.3.12...v0.3.13
[0.3.12]: https://github.com/atshelchin/webacp/compare/v0.3.11...v0.3.12
[0.3.11]: https://github.com/atshelchin/webacp/compare/v0.3.10...v0.3.11
[0.3.10]: https://github.com/atshelchin/webacp/compare/v0.3.9...v0.3.10
[0.3.9]: https://github.com/atshelchin/webacp/compare/v0.3.8...v0.3.9
[0.3.8]: https://github.com/atshelchin/webacp/compare/v0.3.7...v0.3.8
[0.3.7]: https://github.com/atshelchin/webacp/compare/v0.3.6...v0.3.7
[0.3.6]: https://github.com/atshelchin/webacp/compare/v0.3.5...v0.3.6
[0.3.5]: https://github.com/atshelchin/webacp/compare/v0.3.4...v0.3.5
[0.3.4]: https://github.com/atshelchin/webacp/compare/v0.3.3...v0.3.4
[0.3.3]: https://github.com/atshelchin/webacp/compare/v0.3.2...v0.3.3
[0.3.2]: https://github.com/atshelchin/webacp/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/atshelchin/webacp/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/atshelchin/webacp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/atshelchin/webacp/compare/v0.1.7...v0.2.0
[0.1.7]: https://github.com/atshelchin/webacp/compare/v0.1.6...v0.1.7
[0.1.6]: https://github.com/atshelchin/webacp/compare/v0.1.5...v0.1.6
[0.1.5]: https://github.com/atshelchin/webacp/compare/v0.1.4...v0.1.5
[0.1.4]: https://github.com/atshelchin/webacp/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/atshelchin/webacp/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/atshelchin/webacp/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/atshelchin/webacp/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/atshelchin/webacp/releases/tag/v0.1.0
