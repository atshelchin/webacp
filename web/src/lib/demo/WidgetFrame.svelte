<script lang="ts">
	// An agent-made mini app, right in the conversation (no frame around it;
	// a quiet row of actions below, like a reply's), in a sandboxed frame: scripts run, but with an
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

	const VARS = ['--bg', '--panel', '--hover', '--text', '--muted', '--faint', '--line', '--accent', '--accent-soft', '--accent-line', '--ok', '--warn', '--bad', '--c1', '--c2', '--c3', '--c4', '--c5', '--c6', '--mono'];

	function document_(): string {
		const style = getComputedStyle(document.documentElement);
		const vars = VARS.map((v) => `${v}:${style.getPropertyValue(v).trim()}`).join(';');
		const scheme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
		const boot = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{${vars};color-scheme:${scheme}}*,*::before,*::after{box-sizing:border-box}html,body{margin:0;overflow-x:hidden}img,svg,canvas,video,input,select,textarea{max-width:100%}body{padding:16px;background:transparent;color:var(--text);font:14px/1.55 system-ui,-apple-system,'Segoe UI','PingFang SC',sans-serif}
button{font:inherit;font-weight:550;border:1px solid var(--line);background:var(--panel);color:var(--text);border-radius:8px;padding:6px 12px;cursor:pointer}
button:hover{border-color:var(--accent)}button.primary{background:var(--accent);border-color:var(--accent);color:#fff}button.primary:hover{filter:brightness(1.08)}:root{accent-color:var(--accent)}input[type=range]{width:100%}h1,h2,h3{margin:0 0 8px;line-height:1.3}h1{font-size:18px}h2{font-size:16px}h3{font-size:14.5px}
.flow{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px}.flow .node{padding:6px 12px;border:1px solid var(--line);border-radius:999px;font-weight:550;white-space:nowrap}.flow .edge{color:var(--muted);font-size:12.5px;white-space:nowrap}.flow .edge::after{content:' →'}
.stats{display:flex;gap:12px 28px;flex-wrap:wrap}.stats b{display:block;font-size:22px;font-weight:700;letter-spacing:-.01em}.stats small{color:var(--muted);font-size:12.5px}
.chip{display:inline-block;padding:2px 9px;border-radius:999px;background:var(--accent-soft);color:var(--accent);font-size:12.5px;font-weight:550}
.mono{font-family:var(--mono);font-size:12px;overflow-wrap:anywhere}.muted{color:var(--muted)}.tex{font-size:1.05em}input,select,textarea{font:inherit;color:inherit;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:6px 8px}
table{border-collapse:collapse}th,td{border:1px solid var(--line);padding:6px 10px;text-align:left}</style>
<script>(function(){var last=0;window.webacp={reply:function(t){parent.postMessage({webacp:'reply',text:String(t)},'*')},resize:function(){var h=Math.ceil(document.documentElement.getBoundingClientRect().height);if(h!==last){last=h;parent.postMessage({webacp:'resize',height:h},'*')}}};
addEventListener('load',webacp.resize);
webacp.tex=function(root){var els=(root||document).querySelectorAll('.tex:not([data-done])');if(!els.length)return;function go(){els.forEach(function(el){el.setAttribute('data-done','');try{katex.render(el.textContent,el,{throwOnError:false,displayMode:el.tagName==='DIV'})}catch(e){}});webacp.resize()}if(window.katex)return go();var css=document.createElement('link');css.rel='stylesheet';css.href='https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/katex.min.css';document.head.appendChild(css);var js=document.createElement('script');js.src='https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/katex.min.js';js.onload=go;document.head.appendChild(js)};
addEventListener('DOMContentLoaded',function(){webacp.tex()});new ResizeObserver(function(){webacp.resize()}).observe(document.documentElement);})();<\/script>`;
		if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + boot);
		if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}<head>${boot}</head>`);
		return `<!doctype html><html><head>${boot}</head><body>${html}</body></html>`;
	}

	const srcdoc = $derived.by(() => {
		void nonce; // Reload: a new document, the same code
		void expanded;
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
	{#if expanded}
		<div class="bar">
			<span class="title">{title}</span>
			<button class="act" onclick={() => (expanded = false)} aria-label="Back into the conversation"><Icon name="x" size={18} /></button>
		</div>
	{/if}
	<div class="surface">
		{#if showCode}
			<pre class="code">{html}</pre>
		{:else}
			{#key srcdoc}
				<iframe bind:this={frame} {title} sandbox="allow-scripts allow-forms" {srcdoc} style:height={expanded ? '100%' : `${height}px`}></iframe>
			{/key}
		{/if}
	</div>
	{#if !expanded}
		<div class="actions">
			<button class="act" onclick={() => (expanded = true)} aria-label="Full screen" title="Full screen"><Icon name="expand" size={15} /></button>
			<button class="act" onclick={() => nonce++} aria-label="Run it again" title="Run it again"><Icon name="reload" size={15} /></button>
			<button class="act" class:on={showCode} onclick={() => (showCode = !showCode)} aria-label="Show the code" title={showCode ? 'Show the widget' : 'Show the code'}><Icon name="code" size={15} /></button>
		</div>
	{/if}
</div>

<style>
	.widget {
		position: relative;
	}
	/* One soft card, from the page: the widget draws no frame of its own. */
	.surface {
		border: 1px solid var(--line);
		border-radius: 16px;
		background: var(--bg);
		overflow: hidden;
	}
	.expanded .surface {
		border: none;
		border-radius: 0;
		flex: 1;
		display: flex;
		flex-direction: column;
	}
	.widget.expanded {
		position: fixed;
		inset: 0;
		z-index: 30;
		display: flex;
		flex-direction: column;
		background: var(--bg);
		padding-top: env(safe-area-inset-top);
	}
	.bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 10px;
		padding: 8px 10px 8px 16px;
		border-bottom: 1px solid var(--line);
	}
	.title {
		font-size: 14px;
		font-weight: 600;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.actions {
		display: flex;
		gap: 2px;
		margin-top: 4px;
	}
	.act {
		all: unset;
		cursor: pointer;
		color: var(--muted);
		padding: 5px;
		border-radius: 6px;
		display: flex;
	}
	.act:hover,
	.act.on {
		background: var(--hover);
		color: var(--text);
	}
	iframe {
		display: block;
		width: 100%;
		border: none;
		background: transparent;
		color-scheme: normal;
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
</style>
