# GenUI

Turn a folder into a web app whose chat runs on the visitor's own coding agent.

You write a config file and instructions in plain language. GenUI builds a static site from them: a landing page, docs,
and a chat. Visitors connect the agent they already have on their computer (Claude Code, Codex, OpenCode, goose and
others) through [WebACP](../README.md). You run no model and pay for no tokens.

The agent answers with more than text. It places working cards in the conversation, such as exercises, forms, charts and
players, and it updates the same card when you use it.

![Readback, one of the examples: a card shows a change to a payment function, asks what the customer has paid after a timeout, and explains why the picked answer is wrong](docs/chat.png)

## Try it

You need [Bun](https://bun.sh) 1.4.5.

```sh
git clone https://github.com/atshelchin/webacp
cd webacp/genui
bun install
bun scripts/dev.ts examples/readback --fake-agent
```

Open http://localhost:48400 for the landing page and http://localhost:48400/app/ for the chat. `--fake-agent` answers
from a script on your machine, so there is nothing to sign up for and nothing leaves your computer. To use a real agent:

```sh
bun scripts/preview.ts examples/readback
```

Open the address it prints and follow the page. It gives you one line to paste into a terminal, in the folder of a
project you have changes in.

## The examples

- [**Readback**](examples/readback/) asks *you* five questions about the change in your project before you merge it. Every
  answer points at a line of the code. It needs an agent on your own computer: that is where your code is.
- [**Language Studio**](examples/language/) writes exercises from what you want to say, and corrects your answers.
- [**Memory Gym**](examples/memory/) builds a memory palace around a speech, names or numbers you have to remember.
- [**Campaign Coach**](examples/marketing/) scores your copy and rewrites it once.

Each is a config file, instructions and a landing page: Readback's method is
[one page of text](examples/readback/instructions.md).

## Make your own

An app is a folder. There is no front-end code in it.

```text
my-app/
├── app.json          name, colours, first suggestions, what the agent may use
├── instructions.md   how the agent should work, in plain language
├── site.json         the landing page (optional)
├── docs/en/*.md      docs pages (optional)
└── package/          longer reference files the agent reads when it needs them (optional)
```

1. Copy one of the [examples](examples/).
2. Change `id`, `brand` and `chat` in `app.json`, and rewrite `instructions.md`.
3. Look at it with `bun scripts/dev.ts my-app --fake-agent`. Mistakes in the config are listed on the page.
4. Build it with `bun scripts/build.ts my-app --out dist --origin https://my-app.example`, and put `dist/` on any
   static host with HTTPS.

The landing page can carry a card that works right there, before anyone connects anything. The examples each have
one; see `hero.play` in the [config reference](docs/app-config.md) (in Chinese).

## What to know before you build on it

- **Your visitors need a coding agent** on a computer that is switched on. This suits people who already use one.
- **The page asks before the agent acts, if the agent does.** Claude Code, Codex, OpenCode and goose are started in a
  mode that asks. pi never asks, and Hermes asks only for some commands. The page says which case applies.
- **An agent cannot run code in your page.** It sends JSON that is checked before it is shown. HTML and scripts an agent
  writes run only in a sandboxed frame.
- **Conversations and files stay on the visitor's computer.** The connection is encrypted end to end. The model
  behind the agent reads the conversation, as it always does.
- **The default relay is `relay.webacp.dev`.** Each computer has a free week there, then its owner needs a membership.
  You can [run your own relay](../docs/SELF-HOSTING.md) instead.
- **The automated tests run in Chrome only.** Safari's engine and Firefox were tried by hand (2026-12-22), Safari on
  iOS in the simulator: pairing, answering cards and the sandbox work. Calls, the microphone and the camera are not
  tried there. In Safari and Firefox a widget with an endless loop freezes the page; the next time, it waits for you.

## Working on GenUI

```sh
bun run typecheck
bun test                 # unit tests
bun run test:browser     # components and pages in headless Chrome
bun tests/site-run.ts    # the landing pages, their cards played to the end
bun run e2e              # a built site against a scripted computer
```

The rest of the documentation is in Chinese: the [full reference](docs/reference.md), the
[config reference](docs/app-config.md), [security](docs/security.md), [keys for programs](docs/programs.md) and the
[page–agent protocol](PROTOCOL.md).

[MIT](../LICENSE)
