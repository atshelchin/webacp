// A tiny, safe HTML builder: everything interpolated into `html` is escaped unless it
// is already a Html value (the result of `html` or `raw`). Pages are strings; there is
// no DOM at build time.

export class Html {
	constructor(readonly value: string) {}
	toString(): string {
		return this.value;
	}
}

export type Child = Html | string | number | false | null | undefined | Child[];

const ENTITIES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Text or attribute value, escaped for any quoted-attribute or text context. */
export const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => ENTITIES[c]);

/** Trusted markup (from this package or from the Markdown renderer). */
export const raw = (s: string): Html => new Html(s);

function flatten(v: Child): string {
	if (v === null || v === undefined || v === false) return '';
	if (v instanceof Html) return v.value;
	if (Array.isArray(v)) return v.map(flatten).join('');
	return escape(String(v));
}

export function html(strings: TemplateStringsArray, ...values: Child[]): Html {
	let out = strings[0];
	for (let i = 0; i < values.length; i++) out += flatten(values[i]) + strings[i + 1];
	return new Html(out);
}

/** Attributes from an object: `true` → bare attribute, false/null/undefined → omitted. */
export function attrs(a: Record<string, string | number | boolean | null | undefined>): Html {
	let out = '';
	for (const [k, v] of Object.entries(a)) {
		if (v === false || v === null || v === undefined) continue;
		out += v === true ? ` ${k}` : ` ${k}="${escape(String(v))}"`;
	}
	return new Html(out);
}

/** JSON for a `<script type="application/ld+json">` data block: no `</script>` breakout. */
export function jsonScript(data: unknown): Html {
	const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
	return new Html(`<script type="application/ld+json">${json}</script>`);
}

/** Plain text of some markup (for meta descriptions and JSON-LD). */
export function textOf(markup: string): string {
	return markup
		.replace(/<[^>]*>/g, ' ')
		.replace(/&lt;/g, '<')
		.replace(/&gt;/g, '>')
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, '&')
		.replace(/\s+/g, ' ')
		.trim();
}
