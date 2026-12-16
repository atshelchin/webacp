<script lang="ts">
	// An agent-made mini app, right in the conversation (no frame around it;
	// a quiet row of actions below, like a reply's), in a sandboxed frame: scripts run, but with an
	// opaque origin (no `allow-same-origin`), so it cannot reach this page,
	// its keys, cookies or storage. It talks to the page only through
	// `webacp.reply(text)` and `webacp.resize()` (postMessage), checked by source.
	// The frame is preview.webacp.dev/w/ (DESIGN.md §17.4), which writes the widget over itself: its policy, not
	// this page's (a srcdoc frame would get this page's, which runs no script but its own).
	import '../ui/controls.css';
	import { PREVIEW_ORIGIN } from '../../files/preview.ts';
	import Icon from '../ui/Icon.svelte';
	import { KIT_CSS, KIT_IMPORTMAP, KIT_JS, KIT_SCENES } from './widgetKit.ts';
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
		const boot = `${KIT_IMPORTMAP}<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>:root{${vars};color-scheme:${scheme}}${KIT_CSS}</style>
<script>(function(){var last=0;addEventListener('load',function(){parent.postMessage({webacp:'loaded'},'*')});window.webacp={reply:function(t){parent.postMessage({webacp:'reply',text:String(t)},'*')},resize:function(){var h=Math.ceil(document.documentElement.getBoundingClientRect().height);if(h!==last){last=h;parent.postMessage({webacp:'resize',height:h},'*')}}};
addEventListener('load',webacp.resize);
webacp.tex=function(root){var els=(root||document).querySelectorAll('.tex:not([data-done])');if(!els.length)return;function go(){els.forEach(function(el){el.setAttribute('data-done','');try{katex.render(el.textContent,el,{throwOnError:false,displayMode:el.tagName==='DIV'})}catch(e){}});webacp.resize()}if(window.katex)return go();var css=document.createElement('link');css.rel='stylesheet';css.href='https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/katex.min.css';document.head.appendChild(css);var js=document.createElement('script');js.src='https://cdn.jsdelivr.net/npm/katex@0.19.1/dist/katex.min.js';js.onload=go;document.head.appendChild(js)};
addEventListener('DOMContentLoaded',function(){webacp.tex()});new ResizeObserver(function(){webacp.resize()}).observe(document.documentElement);addEventListener('message',function(e){if(e.source===parent&&e.data&&e.data.webacp==='expand'){var c=document.documentElement.classList;c.toggle('expanded',!!e.data.on);c.toggle('fullscreen',e.data.mode==='fullscreen');webacp.resize();requestAnimationFrame(function(){dispatchEvent(new Event('webacp:layout'))})}});})();${KIT_JS}${KIT_SCENES}<\/script>`;
		if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, (m) => m + boot);
		if (/<html[^>]*>/i.test(html)) return html.replace(/<html[^>]*>/i, (m) => `${m}<head>${boot}</head>`);
		return `<!doctype html><html><head>${boot}</head><body>${html}</body></html>`;
	}

	const HOST = `${PREVIEW_ORIGIN}/w/`;

	// The browser's real full screen, around the frame (iPhone Safari has
	// none for pages: the expanded sheet stands in, full screen there).
	let surface: HTMLDivElement | undefined = $state();
	let fullscreen = $state(false);
	const canFullscreen = typeof document !== 'undefined' && !!(document.fullscreenEnabled || (document as any).webkitFullscreenEnabled);
	function enterFullscreen() {
		if (!canFullscreen || !surface) return void (expanded = true);
		const el = surface as any;
		(el.requestFullscreen ?? el.webkitRequestFullscreen)?.call(el)?.catch?.(() => (expanded = true));
	}
	function exitFullscreen() {
		const doc = document as any;
		if (document.fullscreenElement || doc.webkitFullscreenElement) (document.exitFullscreen ?? doc.webkitExitFullscreen)?.call(document);
	}
	$effect(() => {
		const onChange = () => {
			const doc = document as any;
			fullscreen = !!surface && (document.fullscreenElement ?? doc.webkitFullscreenElement) === surface;
		};
		document.addEventListener('fullscreenchange', onChange);
		document.addEventListener('webkitfullscreenchange', onChange);
		return () => {
			document.removeEventListener('fullscreenchange', onChange);
			document.removeEventListener('webkitfullscreenchange', onChange);
		};
	});
	const mode = $derived(fullscreen ? 'fullscreen' : expanded ? 'sheet' : 'inline');
	const tell = () => frame?.contentWindow?.postMessage({ webacp: 'expand', on: mode !== 'inline', mode }, '*');

	// Expanded or full screen: the same frame (its state stays), told to lay out for the room.
	$effect(() => {
		void mode;
		tell();
	});
	$effect(() => {
		const on = expanded;
		if (!on) return;
		const onKey = (e: KeyboardEvent) => e.key === 'Escape' && (expanded = false);
		window.addEventListener('keydown', onKey);
		document.documentElement.style.overflow = 'hidden';
		return () => {
			window.removeEventListener('keydown', onKey);
			document.documentElement.style.overflow = '';
		};
	});

	let lastReplyAt = 0;
	let replyCount = 0;

	$effect(() => {
		const onMessage = (event: MessageEvent) => {
			if (!frame || event.source !== frame.contentWindow || event.origin !== 'null' || !event.data || typeof event.data !== 'object') return;
			// The host is ready (a new frame: the first time, or run again): the widget, for it to write.
			if (event.data.webacp === 'host-ready') frame.contentWindow?.postMessage({ webacp: 'load', html: document_() }, '*');
			if (event.data.webacp === 'loaded') tell();
			if (event.data.webacp === 'resize') height = Math.min(Math.max(Number(event.data.height) || 0, 60), 1400);
			if (event.data.webacp === 'reply' && typeof event.data.text === 'string') {
				// Require recent user interaction and rate-limit replies so an autonomous widget cannot drive the agent on load.
				const active = typeof navigator.userActivation?.isActive === 'boolean' ? navigator.userActivation.isActive : true;
				const now = Date.now();
				if (!active || now - lastReplyAt < 1000 || replyCount >= 20) return;
				lastReplyAt = now;
				replyCount++;
				onreply(event.data.text.slice(0, 20_000));
			}
			if (event.data.webacp === 'copy' && typeof event.data.text === 'string') {
				const active = typeof navigator.userActivation?.isActive === 'boolean' ? navigator.userActivation.isActive : true;
				if (!active) return;
				navigator.clipboard?.writeText(event.data.text.slice(0, 100_000)).catch(() => {});
			}
		};
		window.addEventListener('message', onMessage);
		return () => window.removeEventListener('message', onMessage);
	});
</script>

{#snippet controls(size: number)}
	<button class="act demo-action" onclick={enterFullscreen} aria-label="Full screen" title="Full screen"><Icon name="fullscreen" {size} /></button>
	<button class="act demo-action" onclick={() => nonce++} aria-label="Run it again" title="Run it again"><Icon name="reload" {size} /></button>
	<button class="act demo-action" class:on={showCode} onclick={() => (showCode = !showCode)} aria-label="Show the code" title={showCode ? 'Show the widget' : 'Show the code'}><Icon name="code" {size} /></button>
{/snippet}

<!-- The frame never moves or re-renders when expanding or showing the
     code: a sandboxed app keeps its state. -->
<div
	class="widget"
	class:expanded
	role="presentation"
	onclick={(e) => expanded && e.target === e.currentTarget && (expanded = false)}
>
	<div class="panel" role={expanded ? 'dialog' : undefined} aria-modal={expanded ? 'true' : undefined} aria-label={expanded ? title : undefined}>
		{#if expanded}
			<div class="bar">
				<span class="title demo-truncate">{title}</span>
				<div class="bar-actions">
					{@render controls(16)}
					<button class="act demo-action" onclick={() => (expanded = false)} aria-label="Back into the conversation" title="Close (Esc)"><Icon name="x" size={18} /></button>
				</div>
			</div>
		{/if}
		<div class="surface" class:fullscreen bind:this={surface}>
			{#if fullscreen}<button class="fs-exit" onclick={exitFullscreen} aria-label="Exit full screen" title="Exit full screen (Esc)"><Icon name="x" size={20} /></button>{/if}
			{#if showCode}<pre class="code">{html}</pre>{/if}
			{#key `${nonce}\n${html}`}
				<!-- Run again (or new code): a new frame. -->
				<iframe
					bind:this={frame}
					{title}
					sandbox="allow-scripts allow-forms"
					src={HOST}
					class:hidden={showCode}
					style:height={expanded || fullscreen ? '100%' : `${height}px`}
				></iframe>
			{/key}
		</div>
	</div>
	{#if !expanded}
		<div class="actions">
			<button class="act demo-action" onclick={() => (expanded = true)} aria-label="Larger" title="Larger"><Icon name="expand" size={15} /></button>
			{@render controls(15)}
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
	iframe {
		display: block;
		width: 100%;
		border: none;
		background: transparent;
		color-scheme: normal;
	}
	iframe.hidden {
		display: none;
	}
	/* The browser's full screen: the frame alone, edge to edge. */
	.surface.fullscreen {
		border: none;
		border-radius: 0;
		background: var(--bg);
		display: flex;
		flex-direction: column;
		width: 100vw;
		height: 100vh;
	}
	.surface.fullscreen iframe {
		flex: 1;
		height: 100% !important;
	}
	.fs-exit {
		all: unset;
		cursor: pointer;
		position: absolute;
		top: max(14px, env(safe-area-inset-top));
		right: 14px;
		z-index: 2;
		width: 40px;
		height: 40px;
		border-radius: 50%;
		display: grid;
		place-items: center;
		color: var(--text);
		background: color-mix(in srgb, var(--bg) 75%, transparent);
		backdrop-filter: blur(8px);
		-webkit-backdrop-filter: blur(8px);
		box-shadow: var(--shadow);
	}
	.actions {
		display: flex;
		gap: 2px;
		margin-top: 4px;
	}
	.act {
		padding: 6px;
		border-radius: 8px;
	}
	.act.on {
		background: var(--hover);
		color: var(--text);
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
	/* Expanded: an immersive sheet over a dimmed page, sized for reading and
	   working, not stretched across the whole screen. */
	.widget.expanded {
		position: fixed;
		inset: 0;
		z-index: 40;
		display: grid;
		place-items: center;
		padding: 4vh 4vw;
		background: rgb(10 12 16 / 0.45);
		backdrop-filter: blur(6px);
		-webkit-backdrop-filter: blur(6px);
		animation: fade 0.18s ease-out;
	}
	.expanded .panel {
		width: min(960px, 100%);
		height: min(92vh, 1100px);
		display: flex;
		flex-direction: column;
		background: var(--bg);
		border-radius: 20px;
		overflow: hidden;
		box-shadow: 0 30px 80px -20px rgb(0 0 0 / 0.45);
		animation: rise 0.22s cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	.expanded .bar {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 10px 12px 10px 20px;
		border-bottom: 1px solid var(--line);
		flex: none;
	}
	.expanded .title {
		font-size: 15px;
		font-weight: 600;
		min-width: 0;
	}
	.bar-actions {
		display: flex;
		gap: 2px;
		flex: none;
	}
	.expanded .surface {
		border: none;
		border-radius: 0;
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
	}
	.expanded iframe {
		flex: 1;
	}
	.expanded .code {
		max-height: none;
		flex: 1;
	}
	@keyframes fade {
		from {
			opacity: 0;
		}
	}
	@keyframes rise {
		from {
			opacity: 0;
			transform: translateY(14px) scale(0.985);
		}
	}
	/* Phones: the whole screen. */
	@media (max-width: 640px) {
		.widget.expanded {
			padding: 0;
			background: var(--bg);
			backdrop-filter: none;
		}
		.expanded .panel {
			width: 100%;
			height: 100dvh;
			border-radius: 0;
			box-shadow: none;
			padding-top: env(safe-area-inset-top);
		}
		.expanded .bar {
			padding: 8px 8px 8px 16px;
		}
	}
</style>
