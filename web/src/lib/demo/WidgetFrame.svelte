<script lang="ts">
	// An agent-made mini app, in a sandboxed frame: scripts run, but with an
	// opaque origin (no `allow-same-origin`), so it cannot reach this page,
	// its keys, cookies or storage. It talks to the page only through
	// `webacp.reply(text)` and `webacp.resize()` (postMessage), checked by source.
	import Icon from './Icon.svelte';
	let { title, html, onreply }: { title: string; html: string; onreply: (text: string) => void } = $props();

	let frame: HTMLIFrameElement | undefined = $state();
	let height = $state(160);
	let showCode = $state(false);
	let expanded = $state(false);
	let nonce = $state(0);

	const VARS = ['--bg', '--panel', '--text', '--muted', '--line', '--accent', '--accent-soft', '--ok', '--bad', '--mono'];

	function document_(): string {
		const style = getComputedStyle(document.documentElement);
		const vars = VARS.map((v) => `${v}:${style.getPropertyValue(v).trim()}`).join(';');
		const scheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
		const boot = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{${vars};color-scheme:${scheme}}html,body{margin:0}body{padding:16px;background:var(--bg);color:var(--text);font:14px/1.55 system-ui,-apple-system,'Segoe UI','PingFang SC',sans-serif}
button{font:inherit;font-weight:550;border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:8px;padding:6px 12px;cursor:pointer}
button:hover{border-color:var(--accent)}input,select,textarea{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:6px 8px}
table{border-collapse:collapse}th,td{border:1px solid var(--line);padding:6px 10px;text-align:left}</style>
<script>(function(){var last=0;window.webacp={reply:function(t){parent.postMessage({webacp:'reply',text:String(t)},'*')},resize:function(){var h=Math.ceil(document.documentElement.getBoundingClientRect().height);if(h!==last){last=h;parent.postMessage({webacp:'resize',height:h},'*')}}};
addEventListener('load',webacp.resize);new ResizeObserver(function(){webacp.resize()}).observe(document.documentElement);})();<\/script>`;
		if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + boot);
		if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}<head>${boot}</head>`);
		return `<!doctype html><html><head>${boot}</head><body>${html}</body></html>`;
	}

	const srcdoc = $derived.by(() => {
		void nonce; // Reload: a new document, the same code
		return document_();
	});

	$effect(() => {
		const onMessage = (event: MessageEvent) => {
			if (!frame || event.source !== frame.contentWindow || typeof event.data !== 'object') return;
			if (event.data.webacp === 'resize') height = Math.min(Math.max(Number(event.data.height) || 0, 60), 1400);
			if (event.data.webacp === 'reply' && typeof event.data.text === 'string') onreply(event.data.text.slice(0, 20_000));
		};
		window.addEventListener('message', onMessage);
		return () => window.removeEventListener('message', onMessage);
	});
</script>

<div class="widget" class:expanded>
	<div class="bar">
		<span class="title"><Icon name="panel" size={14} /> {title}</span>
		<div class="actions">
			<button onclick={() => (showCode = !showCode)} class:on={showCode} title="Show the widget's code">Code</button>
			<button onclick={() => nonce++} title="Run it again">Reload</button>
			<button onclick={() => (expanded = !expanded)} title={expanded ? 'Back into the conversation' : 'Larger'}>{expanded ? 'Close' : 'Expand'}</button>
		</div>
	</div>
	{#if showCode}
		<pre class="code">{html}</pre>
	{:else}
		{#key srcdoc}
			<iframe bind:this={frame} {title} sandbox="allow-scripts allow-forms" {srcdoc} style:height={expanded ? '100%' : `${height}px`}></iframe>
		{/key}
	{/if}
</div>

<style>
	.widget {
		border: 1px solid var(--line);
		border-radius: 14px;
		overflow: hidden;
		background: var(--bg);
		box-shadow: var(--shadow);
	}
	.widget.expanded {
		position: fixed;
		inset: 4vh 4vw;
		z-index: 30;
		display: flex;
		flex-direction: column;
		box-shadow: var(--shadow-lg);
	}
	.bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		padding: 8px 10px 8px 14px;
		border-bottom: 1px solid var(--line);
		background: var(--panel);
	}
	.title {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-size: 13.5px;
		font-weight: 600;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.actions {
		display: flex;
		gap: 4px;
	}
	.actions button {
		all: unset;
		cursor: pointer;
		font-size: 12.5px;
		color: var(--muted);
		padding: 3px 8px;
		border-radius: 6px;
	}
	.actions button:hover,
	.actions button.on {
		background: var(--hover);
		color: var(--text);
	}
	iframe {
		display: block;
		width: 100%;
		border: none;
		background: var(--bg);
		flex: 1;
	}
	.code {
		margin: 0;
		padding: 14px 16px;
		max-height: 460px;
		overflow: auto;
		font-family: var(--mono);
		font-size: 12px;
		line-height: 1.55;
		background: var(--code-bg);
		color: var(--code-fg);
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.expanded .code {
		max-height: none;
		flex: 1;
	}
</style>
