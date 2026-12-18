// A short spoken answer to a question the agent asked during a call (a permission): yes, always or no,
// in Chinese or English. Longer speech is not an answer: it goes to the agent as words.

export type SpokenAnswer = 'yes' | 'always' | 'no';

const ALWAYS = ['总是允许', '一直允许', '都允许', '以后都可以', '以后都行'];
const NO = ['不行', '不要', '不可以', '不允许', '拒绝', '不对', '不好', '先别', '别做', '别运行', '别动', '不用', '算了'];
const YES = ['可以', '允许', '同意', '好的', '好', '行', '确定', '没问题', '继续', '去吧', '是的', '对', '嗯'];
/** Words that carry no answer but may come with one ("那就可以吧", "好啊"). */
const FILL = ['那就', '那', '就', '吧', '啊', '呀', '哦', '噢', '喔', '嘛', '了', '呗'];
const EN_ALWAYS = new Set(['always']);
const EN_NO = new Set(['no', 'nope', 'deny', 'dont', 'reject', 'cancel', 'stop', 'not']);
const EN_YES = new Set(['yes', 'yeah', 'yep', 'allow', 'ok', 'okay', 'sure', 'approve', 'fine', 'alright', 'go', 'ahead', 'do']);
const EN_FILL = new Set(['please', 'then', 'just', 'it', 'thanks', 'thank', 'you', 'oh', 'um', 'uh']);
const ZH_WORDS = [...ALWAYS.map((w) => [w, 'always'] as const), ...NO.map((w) => [w, 'no'] as const), ...YES.map((w) => [w, 'yes'] as const), ...FILL.map((w) => [w, ''] as const)].sort((a, b) => b[0].length - a[0].length);

/**
 * The answer `text` is, when it is nothing but an answer: every word an answer word or a filler
 * ("好的", "那就可以吧", "OK go ahead"). Anything else in it ("意思是早上好", "你好啊", the agent's own
 * "就先运行一个" heard back) makes it words for the agent; so does a question ("可以吗？").
 * "No" outweighs "yes" ("don't do it").
 */
export function spokenAnswer(text: string): SpokenAnswer | null {
	if (/[?？吗]/.test(text)) return null;
	const t = text.toLowerCase().replace(/['’]/g, '').replace(/[\s,.!;:，。！、；：~…"“”‘]+/g, ' ').trim();
	if (!t || [...t.replace(/ /g, '')].length > 12 || t.split(' ').length > 4) return null;
	const found = new Set<string>();
	for (const part of t.split(' ')) {
		if (/^[a-z]+$/.test(part)) {
			if (EN_ALWAYS.has(part)) found.add('always');
			else if (EN_NO.has(part)) found.add('no');
			else if (EN_YES.has(part)) found.add('yes');
			else if (!EN_FILL.has(part)) return null;
			continue;
		}
		// Chinese: the longest known word at each place, or it is not an answer.
		for (let i = 0; i < part.length; ) {
			const hit = ZH_WORDS.find(([w]) => part.startsWith(w, i));
			if (!hit) return null;
			if (hit[1]) found.add(hit[1]);
			i += hit[0].length;
		}
	}
	if (found.has('always') && !found.has('no')) return 'always';
	if (found.has('no')) return 'no';
	if (found.has('yes')) return 'yes';
	return null;
}

/** The option of a permission that a spoken answer picks, if it has one. */
export function optionFor<O extends { kind: string; optionId: string }>(answer: SpokenAnswer, options: readonly O[]): O | undefined {
	if (answer === 'always') return options.find((o) => o.kind === 'allow_always');
	if (answer === 'yes') return options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind.startsWith('allow'));
	return options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind.startsWith('reject'));
}
