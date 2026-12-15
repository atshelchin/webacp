// Long-form reference texts for the agent, by topic. The first prompt carries only the
// compact guide; the agent asks for a topic through the `ui_guide` page tool. The topic
// list is static; a text may be a function, usually `() => import(…)`, so that it is
// only downloaded when the agent asks for it.
type GuideText = string | (() => string | Promise<string>);

const guides = new Map<string, { title: string; text: GuideText }>();
/** Topics with a parameter, e.g. "component:<type>": prefix → title and lookup. */
const families = new Map<string, { title: string; text: (rest: string) => string | undefined | Promise<string | undefined> }>();

export function registerGuide(topic: string, title: string, text: GuideText): void {
	guides.set(topic, { title, text });
}

/** A family of topics `<prefix><name>` (listed once, as `<prefix><placeholder>`). */
export function registerGuideFamily(prefix: string, placeholder: string, title: string, text: (rest: string) => string | undefined | Promise<string | undefined>): void {
	families.set(prefix, { title: `${title}|${placeholder}`, text });
}

/** Topics about the widget sandbox: not offered when an app turns widgets off. */
export const WIDGET_TOPICS: ReadonlySet<string> = new Set(['widget', 'libs']);

/** The topics (without those in `hide`). */
export function guideTopics(hide?: ReadonlySet<string>): { topic: string; title: string }[] {
	const out = [...guides].filter(([topic]) => !hide?.has(topic)).map(([topic, g]) => ({ topic, title: g.title }));
	for (const [prefix, f] of families) {
		const [title, placeholder] = f.title.split('|');
		out.unshift({ topic: `${prefix}${placeholder}`, title: title! });
	}
	return out;
}

/** A topic's text, or undefined when there is no such topic. Rejects when its text could
 * not be loaded (e.g. offline). */
export async function getGuide(topic: string): Promise<string | undefined> {
	const g = guides.get(topic);
	if (g) return typeof g.text === 'function' ? await g.text() : g.text;
	for (const [prefix, f] of families) if (topic.startsWith(prefix)) return f.text(topic.slice(prefix.length));
	return undefined;
}
