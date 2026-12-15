// An agent message, cut into what the page renders differently: Markdown,
// figures it placed ({{fig-N}} on a line), and rich blocks written right in
// the text: ```chart (JSON), ```graph (JSON), ```mermaid. Line by line, so a
// ``` fence of another language keeps its contents as code.

export type Part =
	| { kind: 'markdown'; text: string }
	| { kind: 'figure'; id: string }
	| { kind: 'chart' | 'graph'; spec: any; source: string }
	| { kind: 'mermaid'; source: string }
	/** A rich block still being written (streaming), or JSON that does not parse. */
	| { kind: 'pending'; lang: string; source: string; broken?: boolean };

const RICH = /^```\s*(chart|graph|mermaid)\s*$/;
const FIGURE = /^[ \t]*\{\{(fig-\d+)\}\}[ \t]*$/;

export function splitMessage(text: string): Part[] {
	const out: Part[] = [];
	const lines = text.split('\n');
	let markdown: string[] = [];
	let inCode: string | null = null; // the fence that opened a plain code block
	const flush = () => {
		if (markdown.join('\n').trim()) out.push({ kind: 'markdown', text: markdown.join('\n') });
		markdown = [];
	};
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (inCode) {
			markdown.push(line);
			const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
			if (close && close[1][0] === inCode[0] && close[1].length >= inCode.length) inCode = null;
			continue;
		}
		const rich = RICH.exec(line);
		if (rich) {
			const lang = rich[1];
			const body: string[] = [];
			let closed = false;
			for (i++; i < lines.length; i++) {
				if (/^```\s*$/.test(lines[i])) {
					closed = true;
					break;
				}
				body.push(lines[i]);
			}
			flush();
			const source = body.join('\n');
			if (!closed) out.push({ kind: 'pending', lang, source });
			else if (lang === 'mermaid') out.push({ kind: 'mermaid', source });
			else {
				try {
					out.push({ kind: lang as 'chart' | 'graph', spec: JSON.parse(source), source });
				} catch {
					out.push({ kind: 'pending', lang, source, broken: true });
				}
			}
			continue;
		}
		const fence = /^\s*(`{3,}|~{3,})/.exec(line);
		if (fence) {
			inCode = fence[1];
			markdown.push(line);
			continue;
		}
		const figure = FIGURE.exec(line);
		if (figure) {
			flush();
			out.push({ kind: 'figure', id: figure[1] });
			continue;
		}
		markdown.push(line);
	}
	flush();
	return out.length ? out : [{ kind: 'markdown', text }];
}

/** The figure ids a message places. */
export function placedIn(text: string): string[] {
	if (!text.includes('{{fig-')) return [];
	return splitMessage(text).flatMap((p) => (p.kind === 'figure' ? [p.id] : []));
}

const placedCache = new WeakMap<object, { text: string; ids: string[] }>();

/** placedIn for a message, remembered until its text changes: the page asks for every
 * message on each chunk of the one that streams. */
export function placedInMessage(message: { text: string }): string[] {
	const text = message.text;
	const known = placedCache.get(message);
	if (known?.text === text) return known.ids;
	const ids = placedIn(text);
	placedCache.set(message, { text, ids });
	return ids;
}
