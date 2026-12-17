export type ChartExportSpec = {
	type?: 'bar' | 'line' | 'area' | 'pie' | 'donut' | 'scatter';
	categories?: (string | number)[];
	series: { name?: string; data: (number | null | [number, number])[] }[];
	x?: { label?: string };
	y?: { label?: string };
};

function csvCell(value: string | number | null | undefined): string {
	if (value === null || value === undefined) return '';
	const text = String(value);
	return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Exports chart data (categorical, pie/donut, or numeric [x,y] pairs) as RFC-4180 CSV. */
export function chartToCsv(spec: ChartExportSpec, fallbackSeries = (i: number) => `Series ${i + 1}`): string {
	const list = spec.series ?? [];
	const pairs = list.some((s) => s.data.some((d) => Array.isArray(d)));
	const rows: string[] = [];

	if (pairs) {
		const xLabel = spec.x?.label || 'x';
		const yLabel = spec.y?.label || 'y';
		rows.push([csvCell('series'), csvCell(xLabel), csvCell(yLabel)].join(','));
		list.forEach((s, i) => {
			const name = s.name ?? fallbackSeries(i);
			for (const point of s.data) {
				if (!Array.isArray(point)) continue;
				rows.push([csvCell(name), csvCell(point[0]), csvCell(point[1])].join(','));
			}
		});
		return rows.join('\n');
	}

	const count = Math.max(spec.categories?.length ?? 0, ...list.map((s) => s.data.length), 0);
	const headers = [csvCell(spec.x?.label || 'category'), ...list.map((s, i) => csvCell(s.name ?? fallbackSeries(i)))];
	rows.push(headers.join(','));
	for (let r = 0; r < count; r++) {
		const cat = spec.categories?.[r] ?? r + 1;
		const cells = list.map((s) => {
			const d = s.data[r] ?? null;
			return csvCell(Array.isArray(d) ? d[1] : d);
		});
		rows.push([csvCell(cat), ...cells].join(','));
	}
	return rows.join('\n');
}
