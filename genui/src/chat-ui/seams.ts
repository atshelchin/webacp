// Where, in the conversation on screen, the model was given something the
// chat does not show (`_webacp/context/seams`, WebACP PROTOCOL §3.16): read
// on the computer when a conversation is shown and after each of its turns,
// and drawn as a quiet line under the message it came with. The line opens
// the context summary (./inspect.ts) on what came in there.
//
// Loaded after the first turn, with the shared reading side
// (clients/ts/context.ts): neither is part of the first load.
import { type Author, type ContextSeam, type PlacedSeams, placeSeams, readSeams, seamAuthors, shortCount } from '../../../clients/ts/context.ts';
import type { Conversation } from '../chat/types.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { h } from './dom.ts';
import '../i18n/i18n-more.ts';

/** The seams of `session`, placed against the person's messages as `c` lists them. */
export async function readPlaced(c: Conversation, session: string): Promise<PlacedSeams> {
	const told = await readSeams((method, params) => c.askContext(method, params), session);
	const said = c.items.peek().flatMap((item) => (item.kind === 'user' ? [item.text] : []));
	return placeSeams(told, said);
}

/** What says one seam from another: a seam read again that is the same keeps its line. */
export const seamKey = (seam: ContextSeam, later: boolean): string => `${seam.turn}:${seam.ids.length}:${seam.tokens}:${seam.flagged}:${later ? 1 : 0}`;

/** A seam's line. `later`: the context starts further down than the conversation
 * (another session took it over, or the agent summed up what came before). */
export function seamLine(ctx: Ctx, c: Conversation, seam: ContextSeam, later: boolean): HTMLElement {
	const { s } = ctx;
	const agent = ctx.agentName(c);
	const authors = seamAuthors(seam);
	const count = seam.ids.length;
	// Only notes of the agent's own with nothing found in them: said in fewer words.
	const routine = seam.turn > 0 && !seam.flagged && authors.every((a) => a.author === 'agent');
	const one = count === 1;
	const lead =
		seam.turn === 0
			? t(later ? (one ? s.seamStartLaterOne : s.seamStartLater) : one ? s.seamStartOne : s.seamStart, { n: count })
			: routine
				? t(one ? s.seamRoutineOne : s.seamRoutine, { agent, n: count })
				: t(one ? s.seamTurnOne : s.seamTurn, { n: count });
	const words = h('span', 'c-seam-words');
	if (seam.flagged && seam.worst) {
		const flag = h('span', 'c-inspect-flag', t(s.inspectFlagged, { n: seam.flagged }));
		flag.dataset.level = seam.worst;
		words.append(flag);
	}
	words.append(h('span', 'c-seam-lead', lead));
	if (!routine) {
		const name = (author: Author) => (author === 'agent' ? agent : s[`inspectAuthor_${author}`]);
		for (const a of authors) {
			const dot = h('span', 'c-inspect-dot');
			dot.dataset.author = a.author;
			words.append(h('span', 'c-seam-who', dot, `${name(a.author)} ${a.items}`));
		}
		words.append(h('span', 'c-seam-size', `${shortCount(seam.tokens)} ${s.inspectTokens}`));
	}
	const line = h('button', 'c-seam', h('span', 'c-seam-rule'), words, h('span', 'c-seam-rule'));
	line.type = 'button';
	line.title = s.seamOpen;
	if (seam.worst) line.dataset.level = seam.worst;
	line.addEventListener('click', () => void import('./inspect.ts').then((view) => view.openInspector(ctx, seam)));
	return line;
}
