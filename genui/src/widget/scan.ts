// What a widget's HTML refers to on other sites, for the consent card. Informational
// only (enforcement is the sandbox CSP): an inert DOMParser document (no scripts run,
// nothing loads) gives decoded attribute values, and a URL pattern over those values,
// the inline scripts and styles and the raw text finds the rest.

const URL_RE = /\bhttps?:\/\/[^\s"'`<>()\\]+/g;
const MAX_PER_ORIGIN = 6;

/** origin → up to six URLs under it that the HTML mentions. */
export function scanUrls(html: string): Map<string, string[]> {
	const texts = [html];
	try {
		const doc = new DOMParser().parseFromString(html, 'text/html');
		for (const el of doc.querySelectorAll('*')) {
			for (const a of el.attributes) if (a.value.includes('//')) texts.push(a.value);
		}
	} catch {
		// the raw text is scanned anyway
	}
	const found = new Map<string, Set<string>>();
	for (const text of texts) {
		for (const m of text.matchAll(URL_RE)) {
			let url: URL;
			try {
				url = new URL(m[0].replace(/[.,;:]+$/, ''));
			} catch {
				continue;
			}
			const set = found.get(url.origin) ?? new Set<string>();
			if (set.size < MAX_PER_ORIGIN) set.add(url.href.length > 160 ? `${url.href.slice(0, 159)}…` : url.href);
			found.set(url.origin, set);
		}
	}
	return new Map([...found].map(([o, s]) => [o, [...s]]));
}
