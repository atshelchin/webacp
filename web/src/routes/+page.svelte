<script lang="ts">
	const GITHUB = 'https://github.com/atshelchin/webacp';
	const PROTOCOL = GITHUB + '/blob/main/docs/PROTOCOL.md';
	const install = {
		unix: 'curl -fsSL https://webacp.dev/install.sh | sh',
		windows: 'irm https://webacp.dev/install.ps1 | iex'
	};
	const agents = ['Claude Code', 'Codex', 'goose', 'OpenCode', 'Grok Build', 'Antigravity', 'Cursor', 'CodeBuddy', 'DeepSeek'];
	let copied = $state('');
	async function copy(text: string) {
		await navigator.clipboard.writeText(text);
		copied = text;
		setTimeout(() => (copied = ''), 1500);
	}
</script>

<svelte:head>
	<title>webacp — your coding agent, on any web page</title>
	<meta
		name="description"
		content="webacp puts the coding agent already on your computer (Claude Code, Codex, goose, Cursor and more) behind any web app or your phone. Code stays on your machine, you approve every command, and many conversations run at once."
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
		<h1>Your own coding agent, on any web page.</h1>
		<p class="lead">
			webacp puts the agent already running on your computer — Claude Code, Codex, goose, Cursor and others —
			behind a web app, or your phone. Your code never leaves the machine, the agent stays signed in as you, and
			every command it wants to run is a question you answer in the page.
		</p>
		<div class="actions">
			<a class="button" href="/demo">Try the demo</a>
			<a class="button secondary" href="#start">Install</a>
		</div>
		<ul class="points">
			<li>Files stay on your computer</li>
			<li>You approve every command</li>
			<li>Many conversations at once</li>
			<li>Talk to it, hear it back</li>
		</ul>
	</header>

	<section id="how">
		<h2>How it works</h2>
		<ol class="steps">
			<li><strong>An app shows one line.</strong> It installs webacp and carries a pairing code, so you paste it once.</li>
			<li><strong>You confirm on your computer.</strong> The terminal names the site and a six-digit code; the page shows the same one. Nothing pairs unless you say yes.</li>
			<li><strong>The app talks to your agent.</strong> Sessions run in the folders you share, and the agent asks before it acts.</li>
		</ol>
	</section>

	<section>
		<h2>Works with the agents you already use</h2>
		<p class="agents">{#each agents as agent (agent)}<span class="chip">{agent}</span>{/each}</p>
		<p class="note">The demo shows which of these are installed on your computer, and how to add the rest.</p>
	</section>

	<section>
		<h2>What you get</h2>
		<ul class="features">
			<li><strong>Many conversations at once.</strong> Start one, switch away, come back — its agent keeps working in the background.</li>
			<li><strong>Voice, on your machine.</strong> Speak your message and have replies read aloud, without a cloud voice bill.</li>
			<li><strong>Each app its own folder.</strong> Data, notes and history live with the app and move with you to another computer.</li>
		</ul>
	</section>

	<section id="start">
		<h2>Start on your computer</h2>
		<p>Open the <a href="/demo">demo</a>: it shows the exact install command with a pairing code. To install only, without pairing yet:</p>
		<div class="cmd"><span class="os">macOS / Linux</span><code>{install.unix}</code><button class="copy" aria-live="polite" onclick={() => copy(install.unix)}>{copied === install.unix ? 'Copied' : 'Copy'}</button></div>
		<div class="cmd"><span class="os">Windows</span><code>{install.windows}</code><button class="copy" aria-live="polite" onclick={() => copy(install.windows)}>{copied === install.windows ? 'Copied' : 'Copy'}</button></div>
		<p class="note">No admin rights. Prebuilt for macOS (Apple Silicon, Intel), Linux (x86-64, ARM64) and Windows (x86-64).</p>
		<pre class="commands">webacp status             what is paired, what is running
webacp link               a QR code: use this computer from your phone
webacp agents             which agents this computer has
webacp update             update webacp itself
webacp service install    keep sharing in the background, from login on
webacp revoke &lt;origin&gt;    unpair; open pages are cut off at once</pre>
	</section>

	<section>
		<h2>For web app developers</h2>
		<p>
			No SDK. Your page pairs once, opens a signed WebSocket to the relay, and speaks the
			<a href="https://agentclientprotocol.com">Agent Client Protocol</a> to the user's agent, with a few
			<code>_webacp/</code> methods on top. <a href={PROTOCOL}>The protocol</a> has every message, error and
			limit; the <a href={GITHUB + '/tree/main/web/src/lib'}>demo's client</a> is a reference in a few hundred
			lines of TypeScript.
		</p>
	</section>

	<section>
		<h2>Safety</h2>
		<ul>
			<li>Agents work only in folders you share, starting in the mode that asks before acting.</li>
			<li>A page cannot make your computer run a command of its own: the MCP servers it names are dropped.</li>
			<li>Pages can encrypt end to end; when they do, the relay only forwards ciphertext it cannot read.</li>
			<li>Each page holds a key it can use but cannot copy. Unpair any time with one command.</li>
		</ul>
	</section>

	<footer>
		<span>webacp · MIT</span>
		<a href={GITHUB}>Source on GitHub</a>
	</footer>
</div>

<style>
	.site {
		max-width: 1000px;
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
		padding: 56px 0 20px;
	}
	h1 {
		font-size: clamp(32px, 5vw, 50px);
		line-height: 1.08;
		letter-spacing: -0.025em;
		margin: 0 0 18px;
		max-width: 760px;
	}
	.lead {
		font-size: 18px;
		line-height: 1.6;
		color: var(--muted);
		max-width: 720px;
		margin: 0;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 12px;
		margin: 28px 0 20px;
	}
	.button {
		display: inline-block;
		background: var(--accent);
		color: var(--bg);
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
	.points {
		display: flex;
		flex-wrap: wrap;
		gap: 8px 20px;
		padding: 0;
		margin: 24px 0 0;
		list-style: none;
		color: var(--muted);
		font-size: 14.5px;
	}
	.points li::before {
		content: '·';
		margin-right: 8px;
		color: var(--accent);
	}
	section {
		padding: 34px 0 6px;
		border-top: 1px solid var(--line);
		margin-top: 26px;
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
	.agents {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
		margin: 0;
	}
	.chip {
		border: 1px solid var(--line);
		border-radius: 999px;
		padding: 5px 12px;
		font-size: 14px;
		color: var(--text);
	}
	.features {
		padding-left: 18px;
		display: grid;
		gap: 10px;
		margin: 0;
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
	.copy {
		border: 1px solid var(--line);
		background: var(--bg);
		color: var(--text);
		border-radius: 8px;
		padding: 6px 12px;
		font: inherit;
		font-size: 13px;
		cursor: pointer;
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
		margin: 12px 0 0;
	}
	.note {
		color: var(--muted);
		font-size: 14px;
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
		.cmd {
			grid-template-columns: 1fr auto;
		}
		.cmd .os {
			grid-column: 1 / -1;
		}
	}
</style>
