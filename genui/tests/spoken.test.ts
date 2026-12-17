import { describe, expect, test } from 'bun:test';
import { optionFor, spokenAnswer } from '../src/chat/spoken.ts';

describe('a short spoken answer to a permission', () => {
	test('yes, always, no in Chinese and English', () => {
		for (const t of ['可以', '可以。', '好的', '行', '没问题，去吧', 'Yes', 'ok', 'go ahead', 'Sure.']) expect(spokenAnswer(t)).toBe('yes');
		for (const t of ['不行', '不要', '先别', '算了', 'No.', 'nope', "don't"]) expect(spokenAnswer(t)).toBe('no');
		for (const t of ['总是允许', '以后都可以', 'always allow', 'Always']) expect(spokenAnswer(t)).toBe('always');
	});
	test('"不可以" is no, though it holds "可以"', () => {
		expect(spokenAnswer('不可以')).toBe('no');
	});
	test('longer speech is words for the agent, not an answer', () => {
		expect(spokenAnswer('可以，不过先把测试跑一遍再改那个文件')).toBeNull();
		expect(spokenAnswer('yes but please run the tests first')).toBeNull();
		expect(spokenAnswer('今天天气怎么样')).toBeNull();
		expect(spokenAnswer('')).toBeNull();
	});
	test('the option picked from the card', () => {
		const options = [
			{ optionId: 'a', kind: 'allow_always' },
			{ optionId: 'y', kind: 'allow_once' },
			{ optionId: 'n', kind: 'reject_once' },
		];
		expect(optionFor('yes', options)?.optionId).toBe('y');
		expect(optionFor('always', options)?.optionId).toBe('a');
		expect(optionFor('no', options)?.optionId).toBe('n');
		expect(optionFor('always', options.slice(1))).toBeUndefined();
	});
});
