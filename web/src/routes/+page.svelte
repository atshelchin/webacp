<script lang="ts">
	const GITHUB = 'https://github.com/atshelchin/webacp';
	const PROTOCOL = `${GITHUB}/blob/main/docs/PROTOCOL.md`;
	const install = {
		unix: 'curl -fsSL https://relay.webacp.dev/install.sh | sh',
		windows: 'irm https://relay.webacp.dev/install.ps1 | iex'
	};
	let copied = $state('');
	async function copy(text: string) {
		await navigator.clipboard.writeText(text);
		copied = text;
		setTimeout(() => (copied = ''), 1500);
	}
</script>

<svelte:head>
	<title>webacp: use the agent on your computer from the web</title>
	<meta
		name="description"
		content="webacp connects web apps to Claude Code, Codex or goose on your own computer, over an end-to-end encrypted relay. The agent asks before it acts; you answer in the page."
	/>
</svelte:head>

<div class="site">
	<nav>
		<a class="brand" href="/">webacp</a>
		<div class="links">
			<a href="/demo">Demo</a>
			<a href={PROTOCOL}>Protocol</a>
			<a href={GITHUB}>GitHub</a>
		</div>
	</nav>

	<header class="hero">
		<h1>Use the agent on your computer, from the web.</h1>
		<p class="lead">
			webacp connects a web app to Claude Code, Codex or goose running on your own machine. Your code stays where
			it is, your agent stays signed in as you, and every command it wants to run is a question you answer in the
			page.
		</p>
		<div class="actions">
			<a class="button" href="/demo">Try the demo</a>
			<a class="button secondary" href={PROTOCOL}>Read the protocol</a>
		</div>
		<pre class="flow" aria-label="How the pieces connect">web app  ⇄  relay.webacp.dev  ⇄  webacp on your computer  ⇄  your agent
          end-to-end encrypted                     Claude Code · Codex · goose</pre>
	</header>

	<section>
		<h2>How it works</h2>
		<ol class="steps">
			<li>
				<strong>The web app shows one line.</strong>
				It installs <code>webacp</code> and carries a pairing code, so you paste it once and you are done.
			</li>
			<li>
				<strong>You confirm on your computer.</strong>
				The terminal shows which website is asking and a six-digit check code; the page shows the same code.
				Pairing happens only if you say yes.
			</li>
			<li>
				<strong>The app talks to your agent.</strong>
				Sessions run in the folders you share. Before a command or a file change, the agent asks, and the
				question appears in the page.
			</li>
		</ol>
	</section>

	<section>
		<h2>On your computer</h2>
		<p>The web app gives you a command with a pairing code. To only install:</p>
		<div class="cmd">
			<span class="os">macOS / Linux</span><code>{install.unix}</code>
			<button class="secondary" onclick={() => copy(install.unix)}>{copied === install.unix ? 'Copied' : 'Copy'}</button>
		</div>
		<div class="cmd">
			<span class="os">Windows</span><code>{install.windows}</code>
			<button class="secondary" onclick={() => copy(install.windows)}>{copied === install.windows ? 'Copied' : 'Copy'}</button>
		</div>
		<p class="note">No sudo or administrator rights. Prebuilt for macOS, Linux (x86-64, ARM64) and Windows.</p>
		<pre class="commands">webacp pair &lt;code&gt;        pair with a web app
webacp status             what is paired, what is running
webacp apps               the web apps you paired
webacp revoke &lt;origin&gt;    unpair; open pages are cut off at once
webacp service install    keep sharing in the background, from login on</pre>
	</section>

	<section class="grid">
		<div>
			<h2>For web app developers</h2>
			<p>
				There is no SDK to install. Your page pairs once, then opens a signed WebSocket to the relay and speaks
				the <a href="https://agentclientprotocol.com">Agent Client Protocol</a> to the user's agent, with a few
				<code>_webacp/</code> methods on top: list agents and folders, register tools the agent can call in your
				page, resume after a reload.
			</p>
			<p>
				<a href={PROTOCOL}>The protocol</a> (in Chinese) has every message, error and limit. The
				<a href="{GITHUB}/tree/main/web/src/lib">demo's client</a> is a reference in about 400 lines of TypeScript.
			</p>
		</div>
		<div>
			<h2>Safety</h2>
			<ul>
				<li>Agents work only in folders you share, starting in the mode that asks before acting.</li>
				<li>A page cannot make your computer run a command of its own: the MCP servers it names are dropped.</li>
				<li>Messages are encrypted between the page and your computer; the relay forwards ciphertext.</li>
				<li>Each page holds a key its scripts can use but cannot copy. Unpair any time with one command.</li>
			</ul>
		</div>
	</section>

	<footer>
		<span>webacp · MIT</span>
		<a href={GITHUB}>Source on GitHub</a>
	</footer>
</div>

<style>
	.site {
		max-width: 880px;
		margin: 0 auto;
		padding: 0 24px 48px;
	}
	nav {
		display: flex;
		align-items: center;
		justify-content: space-between;
		padding: 20px 0;
	}
	.brand {
		font-weight: 700;
		font-size: 18px;
		color: var(--text);
		text-decoration: none;
		letter-spacing: -0.01em;
	}
	.links {
		display: flex;
		gap: 22px;
	}
	a {
		color: var(--accent);
		text-decoration: none;
	}
	a:hover {
		text-decoration: underline;
	}
	.links a {
		color: var(--muted);
	}
	.hero {
		padding: 56px 0 24px;
	}
	h1 {
		font-size: clamp(32px, 5vw, 46px);
		line-height: 1.1;
		letter-spacing: -0.025em;
		margin: 0 0 18px;
		max-width: 720px;
	}
	.lead {
		font-size: 18px;
		line-height: 1.6;
		color: var(--muted);
		max-width: 680px;
		margin: 0;
	}
	.actions {
		display: flex;
		gap: 12px;
		margin: 28px 0 36px;
	}
	.button {
		display: inline-block;
		background: var(--accent);
		color: #fff;
		padding: 10px 18px;
		border-radius: 8px;
		font-weight: 600;
	}
	.button.secondary {
		background: var(--bg);
		color: var(--text);
		border: 1px solid var(--line);
	}
	.button:hover {
		text-decoration: none;
	}
	pre {
		font-family: var(--mono);
		font-size: 13px;
		line-height: 1.7;
		background: var(--panel);
		border: 1px solid var(--line);
		border-radius: 8px;
		padding: 14px 18px;
		overflow-x: auto;
		margin: 0;
	}
	.flow {
		color: var(--muted);
	}
	section {
		padding: 36px 0 8px;
		border-top: 1px solid var(--line);
		margin-top: 28px;
	}
	h2 {
		font-size: 20px;
		letter-spacing: -0.01em;
		margin: 0 0 14px;
	}
	section p,
	li {
		line-height: 1.65;
	}
	.steps {
		padding-left: 20px;
		display: grid;
		gap: 12px;
	}
	.steps strong {
		display: block;
	}
	.cmd {
		display: grid;
		grid-template-columns: 110px 1fr auto;
		align-items: center;
		gap: 10px;
		padding: 8px 8px 8px 14px;
		border: 1px solid var(--line);
		border-radius: 8px;
		background: var(--panel);
		margin-bottom: 10px;
	}
	.cmd .os {
		font-size: 12px;
		color: var(--muted);
	}
	.cmd code {
		word-break: break-all;
	}
	.note {
		color: var(--muted);
		font-size: 14px;
	}
	.commands {
		margin-top: 12px;
	}
	.grid {
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 40px;
	}
	.grid ul {
		padding-left: 18px;
		margin: 0;
	}
	footer {
		display: flex;
		justify-content: space-between;
		color: var(--muted);
		font-size: 14px;
		border-top: 1px solid var(--line);
		margin-top: 44px;
		padding-top: 20px;
	}
	@media (max-width: 720px) {
		.grid {
			grid-template-columns: 1fr;
			gap: 8px;
		}
		.cmd {
			grid-template-columns: 1fr auto;
		}
		.cmd .os {
			grid-column: 1 / -1;
		}
	}
</style>
