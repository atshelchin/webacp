// A short spoken answer to a question the agent asked during a call (a permission): yes, always or no,
// in Chinese or English. Longer speech is not an answer: it goes to the agent as words.

export type SpokenAnswer = 'yes' | 'always' | 'no';

const ALWAYS = ['总是允许', '一直允许', '都允许', '以后都可以', '以后都行', 'always allow', 'always'];
const NO = ['不行', '不要', '不可以', '不允许', '拒绝', '不对', '不好', '先别', '别做', '别运行', '别动', '不用', '算了', 'no', 'nope', 'deny', 'dont', 'reject', 'cancel', 'stop'];
const YES = ['可以', '允许', '同意', '好的', '好', '行', '确定', '没问题', '继续', '去吧', '是的', '对', '嗯', 'yes', 'yeah', 'yep', 'allow', 'ok', 'okay', 'sure', 'go ahead', 'do it', 'approve'];

export function spokenAnswer(text: string): SpokenAnswer | null {
	const t = text.toLowerCase().replace(/['’]/g, '').replace(/[\s,.!?;:，。！？、；：~…"“”‘]+/g, ' ').trim();
	if (!t || [...t.replace(/ /g, '')].length > 12 || t.split(' ').length > 4) return null;
	const flat = t.replace(/ /g, '');
	const any = (words: string[]) => words.some((w) => (/^[a-z]/.test(w) ? new RegExp(`(^| )${w}( |$)`).test(t) : flat.includes(w)));
	if (any(ALWAYS)) return 'always';
	if (any(NO)) return 'no';
	if (any(YES)) return 'yes';
	return null;
}

/** The option of a permission that a spoken answer picks, if it has one. */
export function optionFor<O extends { kind: string; optionId: string }>(answer: SpokenAnswer, options: readonly O[]): O | undefined {
	if (answer === 'always') return options.find((o) => o.kind === 'allow_always');
	if (answer === 'yes') return options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind.startsWith('allow'));
	return options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind.startsWith('reject'));
}
