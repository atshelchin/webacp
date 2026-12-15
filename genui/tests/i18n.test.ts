// The page's and the engine's strings: the Chinese tables (a chunk of their own) have
// exactly the English keys (./i18n.ts with ./i18n-more.ts), load on demand, and placeholders survive in both.
import { describe, expect, test } from 'bun:test';
import { chatStrings } from '../src/chat/strings.ts';
import '../src/i18n/i18n-more.ts';
import { langOf, loadLanguage, pickStrings } from '../src/i18n/i18n.ts';

const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe('strings', () => {
	test('locale preference → language', () => {
		expect(langOf('auto', 'zh-TW')).toBe('zh');
		expect(langOf('auto', 'de-DE')).toBe('en');
		expect(langOf('en', 'zh-CN')).toBe('en');
		expect(langOf('zh', 'en-US')).toBe('zh');
	});

	test('English needs no load; Chinese loads its chunk, with the engine strings and the rich labels', async () => {
		expect(await loadLanguage('en')).toBeNull();
		const zh = await loadLanguage('zh');
		expect(zh?.ZH_RICH.copy).toBe('复制');
		expect(pickStrings('zh').s.newChat).toBe(zh!.zh.newChat);
		expect(pickStrings('auto', 'zh-CN').lang).toBe('zh');
		expect(pickStrings('en').s.newChat).toBe('New chat');
		expect(chatStrings('zh').voiceMessage).toBe('语音消息');
	});

	test('the Chinese tables have exactly the English keys and the same placeholders', async () => {
		await loadLanguage('zh');
		const { zh } = await import('../src/i18n/i18n-zh.ts');
		const pairs: [Record<string, unknown>, Record<string, unknown>][] = [
			[pickStrings('en').s, zh],
			[chatStrings('en'), chatStrings('zh')],
		];
		for (const [en, other] of pairs) {
			expect(Object.keys(other).sort()).toEqual(Object.keys(en).sort());
			for (const [key, value] of Object.entries(en)) {
				if (typeof value === 'string') expect([key, placeholders(other[key] as string)]).toEqual([key, placeholders(value)]);
			}
		}
	});
});
