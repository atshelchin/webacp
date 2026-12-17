<script lang="ts" module>
	export type ChartSpec = {
		type?: 'bar' | 'line' | 'area' | 'pie' | 'donut' | 'scatter';
		/** x labels (bar, line, area) or slice labels (pie, donut). */
		categories?: (string | number)[];
		/** Numbers per category, or [x, y] pairs (scatter, numeric line). */
		series: { name?: string; data: (number | null | [number, number])[]; color?: string }[];
		stacked?: boolean;
		x?: { label?: string };
		y?: { label?: string; unit?: string; min?: number; max?: number };
		caption?: string;
	};
</script>

<script lang="ts">
	// A data chart the page draws (a semantic component): the agent gives
	// the numbers, the page decides how it looks, in the page's palette.
	// Hover (or tap) shows the values.
	import '../ui/controls.css';
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import { chartToCsv } from './chart-export.ts';
	import { onSchemeChange, palette, slotColor } from './palette.ts';
	let { spec }: { spec: ChartSpec } = $props();
	const t = $derived(ui($lang).chart);

	let width = $state(600);
	let svgEl: SVGSVGElement | undefined = $state();
	let copiedCsv = $state(false);
	let colors = $state(palette());
	$effect(() => onSchemeChange(() => (colors = palette())));

	const type = $derived(spec.type ?? 'bar');
	const round = $derived(type === 'pie' || type === 'donut');
	const series = $derived((spec.series ?? []).map((s, i) => ({ ...s, color: slotColor(s.color, i, colors), name: s.name ?? t.seriesN(i + 1) })));

	async function copyCsv() {
		try {
			await navigator.clipboard.writeText(chartToCsv(spec, (i) => t.seriesN(i + 1)));
			copiedCsv = true;
			setTimeout(() => (copiedCsv = false), 1500);
		} catch {
			// clipboard unavailable
		}
	}

	function downloadSvg() {
		if (!svgEl) return;
		const style = getComputedStyle(document.documentElement);
		const vars = new Map(
			['--bg', '--line', '--faint', '--hover', '--muted', '--text'].map((k) => [k, style.getPropertyValue(k).trim() || '#888'])
		);
		let xml = new XMLSerializer().serializeToString(svgEl);
		xml = xml.replace(/var\((--[a-z-]+)\)/g, (_, name) => vars.get(name) ?? 'currentColor');
		const bg = vars.get('--bg') ?? '#ffffff';
		const standalone = `<?xml version="1.0" encoding="utf-8"?>\n${xml.replace('<svg ', `<svg style="background:${bg};font-family:system-ui,-apple-system,sans-serif" `)}`;
		const url = URL.createObjectURL(new Blob([standalone], { type: 'image/svg+xml;charset=utf-8' }));
		const a = document.createElement('a');
		a.href = url;
		a.download = 'chart.svg';
		a.click();
		setTimeout(() => URL.revokeObjectURL(url), 1000);
	}
	const height = $derived(Math.round(Math.min(340, Math.max(220, width * 0.55))));
	const unit = $derived(spec.y?.unit ?? '');

	// ---- numbers -----------------------------------------------------------------
	const format = (v: number) => {
		const abs = Math.abs(v);
		const text =
			abs >= 1e9 ? `${+(v / 1e9).toFixed(1)}B` : abs >= 1e6 ? `${+(v / 1e6).toFixed(1)}M` : abs >= 1e4 ? `${+(v / 1e3).toFixed(1)}k` : `${+v.toFixed(abs < 1 ? 3 : abs < 10 ? 2 : 1)}`;
		return unit ? `${text}${unit === '%' ? '%' : ` ${unit}`}` : text;
	};
	function ticks(min: number, max: number, count = 5): number[] {
		if (!Number.isFinite(min) || !Number.isFinite(max)) [min, max] = [0, 1];
		if (min > max) [min, max] = [max, min];
		if (min === max) [min, max] = [min - 1, max + 1];
		const step0 = (max - min) / count;
		const mag = 10 ** Math.floor(Math.log10(step0));
		const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= step0) ?? 10 * mag;
		if (!Number.isFinite(step) || step <= 0) return [min, max];
		// From a step at or below the lowest value to one at or above the highest.
		const out: number[] = [];
		const top = Math.ceil(max / step - 1e-9) * step;
		for (let v = Math.floor(min / step + 1e-9) * step; v <= top + step * 1e-9 && out.length < 64; ) {
			out.push(+v.toFixed(10));
			const next = v + step;
			if (next <= v) break;
			v = next;
		}
		return out.length ? out : [min, max];
	}
	const value = (d: number | null | [number, number]) => (Array.isArray(d) ? d[1] : d);
	const pairs = $derived(series.some((s) => s.data.some((d) => Array.isArray(d))));
	const cats = $derived(spec.categories ?? (pairs ? [] : Array.from({ length: Math.max(0, ...series.map((s) => s.data.length)) }, (_, i) => i + 1)));

	// ---- cartesian layout ------------------------------------------------------------
	const yRange = $derived.by(() => {
		let lo = Infinity,
			hi = -Infinity;
		if (spec.stacked && type !== 'scatter') {
			cats.forEach((_, i) => {
				let pos = 0,
					neg = 0;
				for (const s of series) {
					const v = value(s.data[i] ?? null) ?? 0;
					if (v >= 0) pos += v;
					else neg += v;
				}
				hi = Math.max(hi, pos);
				lo = Math.min(lo, neg);
			});
		} else {
			for (const s of series) for (const d of s.data) {
				const v = value(d);
				if (v == null) continue;
				hi = Math.max(hi, v);
				lo = Math.min(lo, v);
			}
		}
		if (!Number.isFinite(lo)) [lo, hi] = [0, 1];
		if (type === 'bar' || type === 'area') lo = Math.min(lo, 0);
		const t = ticks(spec.y?.min ?? lo, spec.y?.max ?? hi);
		return { lo: spec.y?.min ?? t[0], hi: spec.y?.max ?? t[t.length - 1], ticks: t };
	});
	const xRange = $derived.by(() => {
		if (!pairs) return null;
		const xs = series.flatMap((s) => s.data.filter(Array.isArray).map((d) => (d as [number, number])[0]));
		const t = ticks(Math.min(...xs), Math.max(...xs));
		return { lo: t[0], hi: t[t.length - 1], ticks: t };
	});
	const pad = $derived({ top: 14, right: 14, bottom: spec.x?.label ? 44 : 28, left: Math.max(...yRange.ticks.map((t) => format(t).length)) * 7 + 16 });
	const plotW = $derived(Math.max(10, width - pad.left - pad.right));
	const plotH = $derived(Math.max(10, height - pad.top - pad.bottom));
	const sy = (v: number) => pad.top + plotH - ((v - yRange.lo) / (yRange.hi - yRange.lo || 1)) * plotH;
	const band = $derived(plotW / Math.max(1, cats.length));
	const cx = (i: number) => pad.left + band * (i + 0.5);
	const sx = (x: number) => (xRange ? pad.left + ((x - xRange.lo) / (xRange.hi - xRange.lo || 1)) * plotW : 0);
	const labelEvery = $derived(Math.max(1, Math.ceil((Math.max(...cats.map((c) => String(c).length), 1) * 7 + 10) / Math.max(band, 1))));

	const bars = $derived.by(() => {
		if (type !== 'bar') return [];
		const out: { x: number; y: number; w: number; h: number; color: string; i: number }[] = [];
		// Bars stay slim when there are few categories.
		const group = Math.min(band * 0.72, series.length * (spec.stacked ? 44 : 30) + 14);
		cats.forEach((_, i) => {
			let pos = 0,
				neg = 0;
			series.forEach((s, k) => {
				const v = value(s.data[i] ?? null);
				if (v == null) return;
				if (spec.stacked) {
					const base = v >= 0 ? pos : neg;
					const top = base + v;
					if (v >= 0) pos = top;
					else neg = top;
					out.push({ x: cx(i) - group / 2, y: Math.min(sy(top), sy(base)), w: group, h: Math.abs(sy(top) - sy(base)), color: s.color, i });
				} else {
					const w = group / series.length;
					out.push({ x: cx(i) - group / 2 + k * w + 1, y: Math.min(sy(v), sy(0)), w: Math.max(2, w - 2), h: Math.abs(sy(v) - sy(0)), color: s.color, i });
				}
			});
		});
		return out;
	});
	const lines = $derived.by(() => {
		if (type !== 'line' && type !== 'area' && type !== 'scatter') return [];
		return series.map((s) => {
			const pts = s.data
				.map((d, i) => (d == null ? null : Array.isArray(d) ? [sx(d[0]), sy(d[1])] : [cx(i), sy(d)]))
				.filter((p): p is number[] => p != null);
			const path = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
			const area = pts.length ? `${path}L${pts[pts.length - 1][0].toFixed(1)},${sy(Math.max(yRange.lo, 0))}L${pts[0][0].toFixed(1)},${sy(Math.max(yRange.lo, 0))}Z` : '';
			return { color: s.color, pts, path, area };
		});
	});

	// ---- pie --------------------------------------------------------------------
	const slices = $derived.by(() => {
		if (!round) return [];
		const data = (series[0]?.data ?? []).map((d) => Math.max(0, value(d) ?? 0));
		const total = data.reduce((a, b) => a + b, 0) || 1;
		const r = Math.min(width, height) / 2 - 12;
		const inner = type === 'donut' ? r * 0.6 : 0;
		const [ox, oy] = [width / 2, height / 2];
		let angle = -Math.PI / 2;
		return data.map((v, i) => {
			const a0 = angle,
				a1 = angle + (v / total) * Math.PI * 2;
			angle = a1;
			const large = a1 - a0 > Math.PI ? 1 : 0;
			const p = (a: number, rr: number) => `${(ox + Math.cos(a) * rr).toFixed(1)},${(oy + Math.sin(a) * rr).toFixed(1)}`;
			const d = inner
				? `M${p(a0, r)}A${r},${r} 0 ${large} 1 ${p(a1, r)}L${p(a1, inner)}A${inner},${inner} 0 ${large} 0 ${p(a0, inner)}Z`
				: `M${ox},${oy}L${p(a0, r)}A${r},${r} 0 ${large} 1 ${p(a1, r)}Z`;
			const mid = (a0 + a1) / 2;
			const lr = inner ? (r + inner) / 2 : r * 0.62;
			return { d, color: slotColor(undefined, i, colors), share: v / total, label: String(cats[i] ?? i + 1), v, lx: ox + Math.cos(mid) * lr, ly: oy + Math.sin(mid) * lr, i };
		});
	});

	// ---- hover ------------------------------------------------------------------
	let hover = $state<number | null>(null);
	let tip = $state({ x: 0, y: 0 });
	function onMove(event: PointerEvent) {
		const box = (event.currentTarget as SVGElement).getBoundingClientRect();
		const [x, y] = [event.clientX - box.left, event.clientY - box.top];
		tip = { x, y };
		if (round) {
			const target = (event.target as Element).closest('[data-i]');
			hover = target ? Number(target.getAttribute('data-i')) : null;
		} else if (!pairs && cats.length) {
			const i = Math.floor((x - pad.left) / band);
			hover = i >= 0 && i < cats.length ? i : null;
		} else {
			let best = Infinity,
				found: number | null = null;
			lines.forEach((l, k) => l.pts.forEach((p, j) => {
				const d = (p[0] - x) ** 2 + (p[1] - y) ** 2;
				if (d < best && d < 900) [best, found] = [d, k * 10000 + j];
			}));
			hover = found;
		}
	}
	const tipRows = $derived.by(() => {
		if (hover == null) return null;
		if (round) {
			const s = slices[hover];
			return s ? { title: s.label, rows: [{ color: s.color, name: series[0]?.name ?? '', text: `${format(s.v)} · ${(s.share * 100).toFixed(1)}%` }] } : null;
		}
		if (!pairs) {
			return {
				title: String(cats[hover] ?? ''),
				rows: series.map((s) => ({ color: s.color, name: s.name, text: value(s.data[hover!] ?? null) == null ? '—' : format(value(s.data[hover!] ?? null)!) }))
			};
		}
		const s = series[Math.floor(hover / 10000)];
		const d = s?.data.filter((x) => x != null)[hover % 10000] as [number, number] | undefined;
		return d ? { title: s.name, rows: [{ color: s.color, name: spec.x?.label ?? 'x', text: `${+d[0].toFixed(3)}` }, { color: s.color, name: spec.y?.label ?? 'y', text: format(d[1]) }] } : null;
	});
</script>

<figure class="chart">
	<div class="plot" bind:clientWidth={width}>
		<svg bind:this={svgEl} {width} {height} role="img" aria-label={spec.caption ?? t.ariaLabel} onpointermove={onMove} onpointerdown={onMove} onpointerleave={() => (hover = null)}>
			{#if round}
				{#each slices as s (s.i)}
					<path d={s.d} fill={s.color} data-i={s.i} opacity={hover == null || hover === s.i ? 1 : 0.45} stroke="var(--bg)" stroke-width="2" />
					{#if s.share > 0.06}<text x={s.lx} y={s.ly} class="slice">{(s.share * 100).toFixed(0)}%</text>{/if}
				{/each}
			{:else}
				{#each yRange.ticks as t (t)}
					<line x1={pad.left} x2={width - pad.right} y1={sy(t)} y2={sy(t)} class="grid" class:zero={t === 0} />
					<text x={pad.left - 8} y={sy(t)} class="ytick">{format(t)}</text>
				{/each}
				{#if xRange}
					{#each xRange.ticks as t (t)}<text x={sx(t)} y={height - pad.bottom + 18} class="xtick">{+t.toFixed(6)}</text>{/each}
				{:else}
					{#each cats as c, i (i)}
						{#if i % labelEvery === 0}<text x={cx(i)} y={height - pad.bottom + 18} class="xtick">{c}</text>{/if}
					{/each}
				{/if}
				{#if hover != null && !pairs}<rect x={cx(hover) - band / 2} y={pad.top} width={band} height={plotH} class="band" />{/if}
				{#each bars as b, k (k)}
					<rect x={b.x} y={b.y} width={b.w} height={Math.max(1, b.h)} rx="3" fill={b.color} opacity={hover == null || hover === b.i ? 1 : 0.55} />
				{/each}
				{#each lines as l, k (k)}
					{#if type === 'area'}<path d={l.area} fill={l.color} opacity="0.14" />{/if}
					{#if type !== 'scatter'}<path d={l.path} fill="none" stroke={l.color} stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" />{/if}
					{#each l.pts as p, j (j)}
						{#if type === 'scatter' || l.pts.length <= 40 || hover === j}
							<circle cx={p[0]} cy={p[1]} r={type === 'scatter' ? 4.5 : hover === j || hover === k * 10000 + j ? 4.5 : 3} fill={l.color} stroke="var(--bg)" stroke-width="1.5" opacity={type === 'scatter' ? 0.85 : 1} />
						{/if}
					{/each}
				{/each}
				{#if spec.x?.label}<text x={pad.left + plotW / 2} y={height - 8} class="axis">{spec.x.label}</text>{/if}
				{#if spec.y?.label}<text x={pad.left} y={pad.top - 2} class="axis ylab">{spec.y.label}</text>{/if}
			{/if}
		</svg>
		{#if tipRows}
			<div class="tip" style:left="{Math.min(tip.x + 14, width - 170)}px" style:top="{Math.max(tip.y - 10, 0)}px">
				<div class="tip-title">{tipRows.title}</div>
				{#each tipRows.rows as r, i (i)}<div class="tip-row"><i style:background={r.color}></i><span class="demo-truncate">{r.name}</span><b>{r.text}</b></div>{/each}
			</div>
		{/if}
	</div>
	<figcaption class:only-tools={!(round ? slices.length : series.length > 1) && !spec.caption}>
		{#if round}
			{#each slices as s (s.i)}<span class="key"><i style:background={s.color}></i>{s.label}</span>{/each}
		{:else if series.length > 1}
			{#each series as s, i (i)}<span class="key"><i style:background={s.color}></i>{s.name}</span>{/each}
		{/if}
		<div class="chart-tools">
			<button type="button" class="demo-action chart-btn" onclick={() => void copyCsv()} title={t.copyCsv}>
				<Icon name={copiedCsv ? 'check' : 'copy'} size={13} /> <span>{copiedCsv ? t.copiedCsv : t.copyCsv}</span>
			</button>
			<button type="button" class="demo-action chart-btn" onclick={downloadSvg} title={t.downloadSvg}>
				<Icon name="download" size={13} /> <span>{t.downloadSvg}</span>
			</button>
		</div>
		{#if spec.caption}<span class="caption">{spec.caption}</span>{/if}
	</figcaption>
</figure>

<style>
	.chart {
		margin: 0;
		border: 1px solid var(--line);
		border-radius: 16px;
		background: var(--bg);
		padding: 10px 6px 4px;
	}
	.plot {
		position: relative;
		width: 100%;
	}
	svg {
		display: block;
		touch-action: pan-y;
		font-family: inherit;
	}
	.grid {
		stroke: var(--line);
		stroke-width: 1;
	}
	.grid.zero {
		stroke: var(--faint);
	}
	.band {
		fill: var(--hover);
		opacity: 0.6;
	}
	.ytick,
	.xtick,
	.axis {
		fill: var(--muted);
		font-size: 11px;
	}
	.ytick {
		text-anchor: end;
		dominant-baseline: middle;
	}
	.xtick,
	.axis {
		text-anchor: middle;
	}
	.ylab {
		text-anchor: start;
	}
	.slice {
		fill: #fff;
		font-size: 12px;
		font-weight: 650;
		text-anchor: middle;
		dominant-baseline: middle;
		pointer-events: none;
	}
	.tip {
		position: absolute;
		pointer-events: none;
		background: var(--bg);
		border: 1px solid var(--line);
		border-radius: 10px;
		box-shadow: var(--shadow-lg);
		padding: 8px 10px;
		font-size: 12.5px;
		min-width: 120px;
		max-width: 180px;
		z-index: 2;
	}
	.tip-title {
		font-weight: 650;
		margin-bottom: 4px;
	}
	.tip-row {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.tip-row i,
	.key i {
		width: 10px;
		height: 10px;
		border-radius: 3px;
		flex: none;
	}
	.tip-row span {
		flex: 1;
		color: var(--muted);
	}
	figcaption {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px 14px;
		padding: 8px 10px 8px;
		font-size: 13px;
		color: var(--muted);
	}
	.key {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: var(--text);
	}
	.caption {
		flex-basis: 100%;
	}
	figcaption.only-tools {
		padding-top: 2px;
	}
	.chart-tools {
		margin-left: auto;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		opacity: 0.72;
		transition: opacity 140ms ease;
	}
	.chart:hover .chart-tools,
	.chart:focus-within .chart-tools {
		opacity: 1;
	}
	.chart-btn {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		font-size: 11.5px;
		padding: 3px 7px;
		border-radius: 6px;
	}
</style>
