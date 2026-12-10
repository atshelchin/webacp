// The other origin, preview.webacp.dev (webacp DESIGN.md §17.4): web pages and SVG from the person's computer, and
// the demo's widgets, are shown there, never on webacp.dev. See preview/ (the repository root).

/** preview.webacp.dev; a local one (preview/, `wrangler dev` on 5282) while developing, or what the build names. */
export const PREVIEW_ORIGIN: string =
	(import.meta.env.VITE_PREVIEW_ORIGIN as string | undefined) || (import.meta.env.DEV ? 'http://localhost:5282' : 'https://preview.webacp.dev');

/** A file a web page asks for, by its address relative to the page's folder (`img/a.png`): its path on the computer,
 * or null when it is not in that folder or below it. A page sees its own folder only. */
export function inFolder(entry: string, rel: unknown): string | null {
	if (typeof rel !== 'string' || !rel || rel.length > 4096) return null;
	const parts = rel.split('/');
	if (parts.some((p) => !p || p === '.' || p === '..' || /[\\:\0]/.test(p))) return null;
	const cut = Math.max(entry.lastIndexOf('/'), entry.lastIndexOf('\\'));
	if (cut < 0) return null;
	const sep = entry[cut];
	return entry.slice(0, cut) + sep + parts.join(sep);
}
