<script lang="ts" module>
	// Serialize Mermaid initialize + render across all component instances so concurrent
	// diagrams never race on the global mermaid singleton.
	let renderQueue: Promise<unknown> = Promise.resolve();
	let nextDiagramId = 0;

	function scrubMermaidSvg(raw: string): string {
		const doc = new DOMParser().parseFromString(raw, 'image/svg+xml');
		if (doc.getElementsByTagName('parsererror').length) return '';
		const svg = doc.documentElement;
		// Strip any <style> nested inside <foreignObject> (not scoped by Mermaid) and
		// any external URL / @import / script / iframe / image elements.
		for (const el of Array.from(svg.querySelectorAll('script, iframe, object, embed, img, audio, video, foreignObject style'))) {
			el.remove();
		}
		for (const style of Array.from(svg.querySelectorAll('style'))) {
			if (style.parentElement !== svg) {
				style.remove();
				continue;
			}
			const css = style.textContent ?? '';
			if (/\\|@\s*import|url\s*\(|image-set\s*\(|expression\s*\(/i.test(css)) {
				style.textContent = css
					.replace(/@\s*import[^;]*;?/gi, '')
					.replace(/(?:url|image-set|expression)\s*\([^)]*\)/gi, 'none');
			}
		}
		return new XMLSerializer().serializeToString(svg);
	}
</script>

<script lang="ts">
	// Diagrams written in Mermaid (flowcharts, sequence, timelines, mind maps,
	// state, …), drawn in the page's colors and type. Loaded only when a
	// message has one. If the source does not parse, it shows as code.
	import { lang, ui } from '#lib/i18n.ts';
	import LoadingDots from '../ui/LoadingDots.svelte';
	import Icon from '../ui/Icon.svelte';
	import { mix, onSchemeChange, palette, token } from './palette.ts';
	let { source }: { source: string } = $props();

	let svg = $state('');
	let problem = $state('');
	let scheme = $state(0);
	let showSource = $state(false);
	let expanded = $state(false);
	let copied = $state(false);
	const t = $derived(ui($lang).mermaid);
	$effect(() => onSchemeChange(() => scheme++));

	async function copySource() {
		try {
			await navigator.clipboard.writeText(source);
			copied = true;
			setTimeout(() => (copied = false), 1500);
		} catch {
			// clipboard unavailable
		}
	}

	const cache = new Map<string, string>();

	async function draw(src: string) {
		const key = `${scheme}:${src}`;
		if (cache.has(key)) return cache.get(key)!;
		const run = renderQueue.then(async () => {
			const { default: mermaid } = await import('mermaid');
			const [bg, panel, text, muted, line, accent, soft, accentLine] = ['--bg', '--panel', '--text', '--muted', '--line', '--accent', '--accent-soft', '--accent-line'].map(token);
			const colors = palette();
			// Timelines, mind maps, pies: tints of the data palette, lines in the colors themselves.
			const scale = Object.fromEntries(
				colors.flatMap((c, i) => [[`cScale${i}`, mix(c, bg, 0.82)], [`cScaleLabel${i}`, text], [`cScalePeer${i}`, c], [`cScaleInv${i}`, c], [`pie${i + 1}`, c]])
			);
			mermaid.initialize({
				startOnLoad: false,
				securityLevel: 'strict',
				// Lock security-critical options against `%%{init: ...}%%` diagram directives.
				secure: ['secure', 'securityLevel', 'startOnLoad', 'maxTextSize', 'suppressErrorRendering', 'maxEdges', 'dompurifyConfig', 'themeCSS', 'flowchart', 'htmlLabels'],
				dompurifyConfig: {
					FORBID_TAGS: ['img', 'image', 'style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'audio', 'video'],
					FORBID_ATTR: ['style', 'href', 'xlink:href', 'src', 'srcset']
				},
				theme: 'base',
				fontFamily: getComputedStyle(document.body).fontFamily,
				themeVariables: {
					fontSize: '14px',
					background: bg,
					primaryColor: soft,
					primaryBorderColor: accentLine,
					primaryTextColor: text,
					secondaryColor: panel,
					secondaryBorderColor: line,
					secondaryTextColor: text,
					tertiaryColor: panel,
					tertiaryBorderColor: line,
					tertiaryTextColor: text,
					mainBkg: soft,
					nodeBorder: accentLine,
					clusterBkg: panel,
					clusterBorder: line,
					lineColor: muted,
					textColor: text,
					titleColor: text,
					edgeLabelBackground: bg,
					actorBkg: soft,
					actorBorder: accentLine,
					actorTextColor: text,
					signalColor: muted,
					signalTextColor: text,
					labelBoxBkgColor: panel,
					labelBoxBorderColor: line,
					noteBkgColor: panel,
					noteBorderColor: line,
					noteTextColor: text,
					activationBkgColor: panel,
					sequenceNumberColor: bg,
					git0: accent,
					...scale
				},
				flowchart: { curve: 'basis', padding: 12, htmlLabels: true },
				sequence: { mirrorActors: false }
			});
			const { svg: rendered } = await mermaid.render(`mmd-${Date.now().toString(36)}-${nextDiagramId++}`, src);
			const clean = scrubMermaidSvg(rendered);
			if (cache.size >= 32) cache.delete(cache.keys().next().value!);
			cache.set(key, clean);
			return clean;
		});
		renderQueue = run.catch(() => {});
		return run;
	}

	$effect(() => {
		void scheme;
		const src = source.trim();
		let current = true;
		problem = '';
		draw(src)
			.then((out) => current && (svg = out))
			.catch((error) => current && ((svg = ''), (problem = error?.message?.split('\n')[0] ?? String(error))));
		return () => (current = false);
	});
</script>

{#if svg}
	<figure class="diagram">
		<div class="mmd-bar">
			<button type="button" onclick={() => (showSource = !showSource)}>{showSource ? t.diagram : t.source}</button>
			<button type="button" onclick={copySource}>{copied ? t.copied : t.copy}</button>
			<button type="button" onclick={() => (expanded = true)} aria-label={t.expand} title={t.expand}><Icon name="expand" size={13} /></button>
		</div>
		{#if showSource}
			<pre class="mmd-src">{source}</pre>
		{:else}
			{@html svg}
		{/if}
	</figure>
	{#if expanded}
		<div class="mmd-backdrop" role="presentation" onclick={(e) => e.target === e.currentTarget && (expanded = false)}>
			<div class="mmd-modal" role="dialog" aria-modal="true" aria-label={t.diagram}>
				<button type="button" class="mmd-close" onclick={() => (expanded = false)} aria-label={t.close}><Icon name="x" size={16} /></button>
				<div class="mmd-canvas">{@html svg}</div>
			</div>
		</div>
	{/if}
{:else if problem}
	<figure class="diagram broken">
		<pre>{source}</pre>
		<figcaption>{t.failed(problem)}</figcaption>
	</figure>
{:else}
	<figure class="diagram loading" aria-busy="true"><LoadingDots /></figure>
{/if}

<style>
	.diagram {
		position: relative;
		margin: 0;
		border: 1px solid var(--line);
		border-radius: 16px;
		background: var(--bg);
		padding: 16px;
		overflow-x: auto;
		display: flex;
		justify-content: center;
	}
	.mmd-bar {
		position: absolute;
		top: 8px;
		right: 8px;
		display: flex;
		align-items: center;
		gap: 4px;
		opacity: 0;
		transition: opacity 0.15s;
	}
	.diagram:hover .mmd-bar,
	.diagram:focus-within .mmd-bar {
		opacity: 1;
	}
	@media (hover: none) {
		.mmd-bar {
			opacity: 1;
		}
	}
	.mmd-bar button {
		all: unset;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		font-size: 11.5px;
		padding: 3px 8px;
		border-radius: 6px;
		border: 1px solid var(--line);
		background: var(--card);
		color: var(--muted);
	}
	.mmd-bar button:hover {
		color: var(--text);
		border-color: var(--line-strong);
	}
	.mmd-src {
		width: 100%;
		margin: 0;
		padding-top: 18px;
		font-family: var(--mono);
		font-size: 12.5px;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
	.mmd-backdrop {
		position: fixed;
		inset: 0;
		z-index: 45;
		background: rgba(0, 0, 0, 0.55);
		display: grid;
		place-items: center;
		padding: 24px;
	}
	.mmd-modal {
		position: relative;
		max-width: 92vw;
		max-height: 88dvh;
		overflow: auto;
		border: 1px solid var(--line);
		border-radius: 16px;
		background: var(--bg);
		padding: 28px;
		box-shadow: var(--shadow-lg);
	}
	.mmd-close {
		all: unset;
		position: absolute;
		top: 10px;
		right: 10px;
		cursor: pointer;
		display: grid;
		place-items: center;
		width: 28px;
		height: 28px;
		border-radius: 50%;
		color: var(--muted);
	}
	.mmd-close:hover {
		background: var(--hover);
		color: var(--text);
	}
	.mmd-canvas :global(svg) {
		max-width: 100%;
		height: auto;
	}
	.diagram :global(svg) {
		max-width: 100%;
		height: auto;
	}
	.broken {
		display: block;
	}
	.broken pre {
		margin: 0;
		font-family: var(--mono);
		font-size: 12px;
		white-space: pre-wrap;
	}
	.broken figcaption {
		margin-top: 8px;
		font-size: 12.5px;
		color: var(--bad);
	}
	.loading {
		min-height: 90px;
		align-items: center;
	}
	/* Fingers: the buttons are always there, so they get a row of their own above the diagram (floating, they
	   covered its first node), each big enough to hit. */
	@media (hover: none) and (pointer: coarse) {
		.diagram {
			flex-direction: column;
			align-items: safe center;
			padding-top: 8px;
		}
		.mmd-bar {
			position: static;
			align-self: flex-end;
			margin: 0 -8px 8px 0;
			gap: 6px;
		}
		.mmd-bar button {
			min-height: 40px;
			padding: 0 12px;
			font-size: 13px;
			border-radius: 10px;
		}
	}
</style>
