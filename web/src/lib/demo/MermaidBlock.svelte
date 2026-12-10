<script lang="ts">
	// Diagrams written in Mermaid (flowcharts, sequence, timelines, mind maps,
	// state, …), drawn in the page's colors and type. Loaded only when a
	// message has one. If the source does not parse, it shows as code.
	import { mix, onSchemeChange, palette, token } from './palette.ts';
	let { source }: { source: string } = $props();

	let svg = $state('');
	let problem = $state('');
	let scheme = $state(0);
	$effect(() => onSchemeChange(() => scheme++));

	const cache = new Map<string, string>();
	let counter = 0;

	async function draw(src: string) {
		const key = `${scheme}:${src}`;
		if (cache.has(key)) return cache.get(key)!;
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
		const { svg } = await mermaid.render(`mmd-${Date.now().toString(36)}-${counter++}`, src);
		cache.set(key, svg);
		return svg;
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
	<figure class="diagram">{@html svg}</figure>
{:else if problem}
	<figure class="diagram broken">
		<pre>{source}</pre>
		<figcaption>This diagram could not be drawn: {problem}</figcaption>
	</figure>
{:else}
	<figure class="diagram loading" aria-busy="true"><span class="dots"><i></i><i></i><i></i></span></figure>
{/if}

<style>
	.diagram {
		margin: 0;
		border: 1px solid var(--line);
		border-radius: 16px;
		background: var(--bg);
		padding: 16px;
		overflow-x: auto;
		display: flex;
		justify-content: center;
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
	.dots {
		display: inline-flex;
		gap: 4px;
	}
	.dots i {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--muted);
		animation: blink 1.2s infinite ease-in-out;
	}
	.dots i:nth-child(2) {
		animation-delay: 0.15s;
	}
	.dots i:nth-child(3) {
		animation-delay: 0.3s;
	}
	@keyframes blink {
		0%,
		80%,
		100% {
			opacity: 0.25;
		}
		40% {
			opacity: 1;
		}
	}
</style>
