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
	test('only an answer and nothing else: a greeting, a question or the agent’s own words heard back are words', () => {
		// Heard on a real iPhone: a German lesson's "意思是早上好" and the agent's own "可以吗？" / "就先运行一个"
		// (from "我需要先运行一个命令，可以吗？") came back through the speaker; each held a yes word.
		for (const t of ['意思是早上好', '早上好', '你好啊。', '可以吗？', '就先运行一个。', '要先运行一个。', '这在运行已经个。', '好吧，那就这样', 'ok?']) expect(spokenAnswer(t)).toBeNull();
		for (const t of ['那就可以吧', '好啊', '行吧', 'yes please', 'OK go ahead', 'do it']) expect(spokenAnswer(t)).toBe('yes');
		expect(spokenAnswer("don't do it")).toBe('no');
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
