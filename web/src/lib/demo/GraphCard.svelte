<script lang="ts" module>
	export type GraphSpec = {
		caption?: string;
		/** `fn` is y as a function of x ("x^3+7", "sqrt(x^3+7)"); `implicit` is
		 * an expression in x and y that is 0 on the curve ("y^2-x^3-7"). */
		functions?: { fn?: string; implicit?: string; label?: string; color?: string }[];
		points?: { x: number; y: number; label?: string; color?: string }[];
		lines?: { from: [number, number]; to: [number, number]; label?: string; color?: string; dashed?: boolean }[];
		x?: [number, number];
		y?: [number, number];
	};
</script>

<script lang="ts">
	// A function graph the page draws itself (a semantic component): the
	// agent says what to plot, the page decides how it looks, the same way
	// every time. Drag to pan, scroll or pinch to zoom.
	import Icon from './Icon.svelte';
	let { spec }: { spec: GraphSpec } = $props();

	let box: HTMLDivElement | undefined = $state();
	let problem = $state('');
	let nonce = $state(0);
	// The page's data palette (--c1 … --c6, light or dark): the agent picks
	// a slot ("c2"), never its own colors, so every figure matches.
	let palette = $state<string[]>([]);
	const readPalette = () => {
		const style = getComputedStyle(document.documentElement);
		palette = [1, 2, 3, 4, 5, 6].map((n) => style.getPropertyValue(`--c${n}`).trim());
	};
	readPalette();
	const color = (given: string | undefined, i: number) => {
		const slot = /^(?:c|--c|var\(--c)?([1-6])\)?$/.exec((given ?? '').trim());
		return palette[(slot ? Number(slot[1]) - 1 : i) % palette.length];
	};
	$effect(() => {
		const scheme = matchMedia('(prefers-color-scheme: dark)');
		const change = () => (readPalette(), nonce++);
		scheme.addEventListener('change', change);
		return () => scheme.removeEventListener('change', change);
	});

	$effect(() => {
		void nonce;
		const target = box;
		if (!target) return;
		let disposed = false;
		let observer: ResizeObserver | undefined;
		(async () => {
			try {
				// A CommonJS package: its default export may come one level deeper.
				const mod: any = await import('function-plot');
				const functionPlot = typeof mod.default === 'function' ? mod.default : mod.default?.default;
				if (disposed) return;
				const draw = () => {
					target.innerHTML = '';
					const width = target.clientWidth;
					const height = Math.round(Math.min(380, Math.max(240, width * 0.62)));
					const data: any[] = [];
					(spec.functions ?? []).forEach((f, i) => {
						if (f.implicit) data.push({ fn: f.implicit.replace(/\s*=\s*0\s*$/, ''), fnType: 'implicit', color: color(f.color, i) });
						else if (f.fn) data.push({ fn: f.fn, color: color(f.color, i), graphType: 'polyline', nSamples: 600 });
					});
					(spec.lines ?? []).forEach((l, i) => {
						data.push({ points: [l.from, l.to], fnType: 'points', graphType: 'polyline', color: l.color ? color(l.color, i) : getComputedStyle(document.documentElement).getPropertyValue('--faint').trim(), attr: l.dashed ? { 'stroke-dasharray': '5,4' } : {} });
						void i;
					});
					(spec.points ?? []).forEach((p, i) => {
						data.push({ points: [[p.x, p.y]], fnType: 'points', graphType: 'scatter', color: color(p.color, i + 2), attr: { r: 5 } });
					});
					const plot = functionPlot({
						target,
						width,
						height,
						grid: true,
						disableZoom: false,
						xAxis: { domain: spec.x ?? [-5, 5] },
						yAxis: { domain: spec.y ?? [-5, 5] },
						data
					});
					// Labels next to points and lines, kept in place while zooming.
					const svg = target.querySelector('svg');
					const layer = target.querySelector('.content') ?? svg;
					const labels: { el: SVGTextElement; x: number; y: number }[] = [];
					const add = (text: string, x: number, y: number, fill: string) => {
						const el = document.createElementNS('http://www.w3.org/2000/svg', 'text');
						el.textContent = text;
						el.setAttribute('class', 'graph-label');
						el.setAttribute('fill', fill);
						layer?.appendChild(el);
						labels.push({ el, x, y });
					};
					(spec.points ?? []).forEach((p, i) => p.label && add(p.label, p.x, p.y, color(p.color, i + 2)));
					(spec.lines ?? []).forEach((l, i) => l.label && add(l.label, (l.from[0] + l.to[0]) / 2, (l.from[1] + l.to[1]) / 2, l.color ? color(l.color, i) : 'var(--muted)'));
					const place = () => {
						// Points as solid dots, in their color.
						target.querySelectorAll('.scatter circle, circle').forEach((c) => {
							const stroke = c.getAttribute('stroke') || (c as SVGElement).style.stroke;
							c.setAttribute('r', '5');
							if (stroke) (c as SVGElement).style.fill = stroke;
						});
						const { xScale, yScale } = plot.meta as any;
						for (const l of labels) {
							l.el.setAttribute('x', String(xScale(l.x) + 8));
							l.el.setAttribute('y', String(yScale(l.y) - 8));
						}
					};
					place();
					plot.on('all:zoom', place);
				};
				draw();
				let lastWidth = target.clientWidth;
				observer = new ResizeObserver(() => {
					if (Math.abs(target.clientWidth - lastWidth) > 8) {
						lastWidth = target.clientWidth;
						draw();
					}
				});
				observer.observe(target);
			} catch (error) {
				problem = `Could not draw the graph: ${error instanceof Error ? error.message : error}`;
			}
		})();
		return () => {
			disposed = true;
			observer?.disconnect();
		};
	});

	const legend = $derived([
		...(spec.functions ?? []).map((f, i) => ({ label: f.label ?? f.fn ?? f.implicit ?? '', color: color(f.color, i) }))
	].filter((l) => l.label));
</script>

<figure class="graph">
	<div class="plot" bind:this={box}></div>
	{#if problem}<p class="problem">{problem}</p>{/if}
	<figcaption>
		{#each legend as l (l.label)}<span class="key"><i style:background={l.color}></i>{l.label}</span>{/each}
		{#if spec.caption}<span class="caption">{spec.caption}</span>{/if}
		<button class="reset" onclick={() => nonce++} aria-label="Reset the view" title="Reset the view"><Icon name="reload" size={14} /></button>
	</figcaption>
</figure>

<style>
	.graph {
		margin: 0;
		border: 1px solid var(--line);
		border-radius: 16px;
		overflow: hidden;
		background: var(--bg);
	}
	.plot {
		width: 100%;
		touch-action: none;
	}
	.plot :global(svg) {
		display: block;
		font-family: inherit;
	}
	.plot :global(.function-plot .tick text),
	.plot :global(.function-plot .axis text) {
		fill: var(--muted);
		font-size: 11px;
	}
	.plot :global(.function-plot .tick line),
	.plot :global(.function-plot .domain) {
		stroke: var(--line);
	}
	.plot :global(.function-plot .x.grid .tick line),
	.plot :global(.function-plot .y.grid .tick line) {
		stroke: color-mix(in srgb, var(--line) 60%, transparent);
	}
	.plot :global(.function-plot .origin) {
		stroke: var(--muted);
		opacity: 0.5;
	}
	.plot :global(.function-plot .line) {
		stroke-width: 2.2px;
	}
	.plot :global(.function-plot .tip) {
		display: none;
	}
	.plot :global(.graph-label) {
		font-size: 12.5px;
		font-weight: 650;
		paint-order: stroke;
		stroke: var(--bg);
		stroke-width: 3px;
	}
	figcaption {
		display: flex;
		align-items: center;
		flex-wrap: wrap;
		gap: 6px 14px;
		padding: 8px 12px 10px 14px;
		border-top: 1px solid var(--line);
		font-size: 13px;
		color: var(--muted);
	}
	.key {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		font-family: var(--mono);
		font-size: 12.5px;
		color: var(--text);
	}
	.key i {
		width: 14px;
		height: 3px;
		border-radius: 2px;
	}
	.caption {
		flex: 1;
		min-width: 160px;
	}
	.reset {
		all: unset;
		cursor: pointer;
		margin-left: auto;
		display: flex;
		padding: 5px;
		border-radius: 6px;
	}
	.reset:hover {
		background: var(--hover);
		color: var(--text);
	}
	.problem {
		color: var(--bad);
		font-size: 13px;
		padding: 8px 14px;
		margin: 0;
	}
</style>
