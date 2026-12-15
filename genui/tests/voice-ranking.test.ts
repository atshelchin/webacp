// Choosing a browser voice (src/chat/voices.ts) against real and modelled lists
// (tests/voice-fixtures.ts says which is which): the pick per language, never a
// novelty or Eloquence voice while another exists, tiers, regions, boundaries.
import { describe, expect, test } from 'bun:test';
import { isBasicVoice, languageMatch, localFallback, onlyPlainVoices, parseTag, pickVoice, rankVoices, reportsBoundaries, voiceTier, type VoiceLike } from '../src/chat/voices.ts';
import { CHROME_ANDROID, CHROME_WINDOWS, EDGE_WINDOWS, MAC_CHROME, SAFARI_MAC_PREMIUM } from './voice-fixtures.ts';

const LANGS = ['en-US', 'en-GB', 'zh-CN', 'zh-TW', 'zh-HK', 'ja-JP', 'de-DE'] as const;
// Chrome really names these two with a no-break space after "Google".
const MANDARIN = 'Google\u00a0普通话（中国大陆）';
const CANTONESE = 'Google\u00a0粤語（香港）';
const best = (list: readonly VoiceLike[], lang: string) => rankVoices(list, lang)[0]?.voice.name;

describe('voice ranking', () => {
	test('this Mac, Chrome (real dump): the Google neural voice per language, never Albert / Fred / Eddy', () => {
		expect(Object.fromEntries(LANGS.map((l) => [l, best(MAC_CHROME, l)]))).toEqual({
			'en-US': 'Google US English',
			'en-GB': 'Google UK English Female',
			'zh-CN': MANDARIN,
			'zh-TW': 'Google 國語（臺灣）',
			'zh-HK': CANTONESE,
			'ja-JP': 'Google 日本語',
			'de-DE': 'Google Deutsch',
		});
	});

	test('this Mac offline (local voices only): the ordinary good voice of the right region', () => {
		const local = MAC_CHROME.filter((v) => v.localService);
		expect(Object.fromEntries(LANGS.map((l) => [l, best(local, l)]))).toEqual({
			'en-US': 'Samantha',
			'en-GB': 'Daniel',
			'zh-CN': 'Tingting',
			'zh-TW': 'Meijia',
			'zh-HK': 'Sinji', // reported as yue-HK
			'ja-JP': 'Kyoko',
			'de-DE': 'Anna',
		});
		// The same as the fallback after a remote voice fails.
		for (const l of LANGS) expect(localFallback(MAC_CHROME, l)?.voice.name).toBe(best(local, l)!);
	});

	test('Edge (modelled): its online natural voices, region kept', () => {
		expect(Object.fromEntries(LANGS.map((l) => [l, best(EDGE_WINDOWS, l)]))).toEqual({
			'en-US': 'Microsoft AndrewMultilingual Online (Natural) - English (United States)',
			'en-GB': 'Microsoft Libby Online (Natural) - English (United Kingdom)',
			'zh-CN': 'Microsoft Xiaoxiao Online (Natural) - Chinese (Mainland)',
			'zh-TW': 'Microsoft HsiaoChen Online (Natural) - Chinese (Taiwan)',
			'zh-HK': 'Microsoft HiuGaai Online (Natural) - Chinese (Cantonese Traditional)',
			'ja-JP': 'Microsoft Nanami Online (Natural) - Japanese (Japan)',
			'de-DE': 'Microsoft Katja Online (Natural) - German (Germany)',
		});
	});

	test('Safari with Premium / Enhanced voices (modelled): Premium > Enhanced > compact, localized names understood', () => {
		expect(Object.fromEntries(LANGS.map((l) => [l, best(SAFARI_MAC_PREMIUM, l)]))).toEqual({
			'en-US': 'Ava (Premium)',
			'en-GB': 'Daniel (Enhanced)',
			'zh-CN': 'Lili（高音质）',
			'zh-TW': 'Meijia',
			'zh-HK': 'Sinji',
			'ja-JP': 'Kyoko (Enhanced)',
			'de-DE': 'Anna',
		});
		const zh = rankVoices(SAFARI_MAC_PREMIUM, 'zh-CN').map((r) => [r.voice.name, r.tier]);
		// Mainland first by tier; Taiwan (same language) and Hong Kong (Cantonese) after; formant voices last.
		expect(zh).toEqual([
			['Lili（高音质）', 'natural'],
			['Tingting（优化音质）', 'enhanced'],
			['Tingting', 'standard'],
			['Meijia', 'standard'],
			['Sinji', 'standard'],
			['Eddy (中文（中国大陆）)', 'basic'],
			['Flo (中文（台湾）)', 'basic'],
		]);
	});

	test('Chrome on Windows (modelled): Google voices first, the SAPI ones offline', () => {
		expect(Object.fromEntries(LANGS.map((l) => [l, best(CHROME_WINDOWS, l)]))).toEqual({
			'en-US': 'Google US English',
			'en-GB': 'Google UK English Female',
			'zh-CN': 'Google 普通话（中国大陆）',
			'zh-TW': 'Google 國語（臺灣）',
			'zh-HK': 'Google 粤語（香港）',
			'ja-JP': 'Google 日本語',
			'de-DE': 'Google Deutsch',
		});
		expect(localFallback(CHROME_WINDOWS, 'en-US')?.voice.name).toBe('Microsoft David - English (United States)');
		expect(localFallback(CHROME_WINDOWS, 'zh-CN')?.voice.name).toBe('Microsoft Huihui - Chinese (Simplified, PRC)');
		// No Taiwanese voice offline: the Mainland one (same language, other region).
		expect(localFallback(CHROME_WINDOWS, 'zh-TW')?.voice.name).toBe('Microsoft Huihui - Chinese (Simplified, PRC)');
		expect(localFallback(CHROME_WINDOWS, 'zh-TW')?.match).toBe(2);
	});

	test('Android (modelled): one voice per language, `_` tags normalised, Cantonese by yue-HK', () => {
		expect(Object.fromEntries(LANGS.map((l) => [l, best(CHROME_ANDROID, l)]))).toEqual({
			'en-US': 'English United States',
			'en-GB': 'English United Kingdom',
			'zh-CN': 'Chinese China',
			'zh-TW': 'Chinese Taiwan',
			'zh-HK': 'Chinese Hong Kong',
			'ja-JP': 'Japanese Japan',
			'de-DE': 'German Germany',
		});
	});

	test('no novelty or Eloquence voice is ever chosen while another voice speaks the language', () => {
		for (const list of [MAC_CHROME, MAC_CHROME.filter((v) => v.localService), EDGE_WINDOWS, SAFARI_MAC_PREMIUM, CHROME_WINDOWS, CHROME_ANDROID]) {
			const langs = [...new Set(list.map((v) => v.lang.replace('_', '-')))];
			for (const lang of langs) {
				const ranked = rankVoices(list, lang);
				const anyGood = ranked.some((r) => r.tier !== 'basic');
				if (anyGood) expect([lang, ranked[0]!.tier]).not.toEqual([lang, 'basic']);
			}
		}
		// Every novelty / Eloquence voice of the real list is recognised, whatever its suffix.
		const names = MAC_CHROME.filter((v) => isBasicVoice(v)).map((v) => v.name.replace(/ \(.*$/, ''));
		expect([...new Set(names)].sort()).toEqual(
			['Albert', 'Bad News', 'Bahh', 'Bells', 'Boing', 'Bubbles', 'Cellos', 'Eddy', 'Flo', 'Fred', 'Good News', 'Grandma', 'Grandpa', 'Jester', 'Junior', 'Kathy', 'Organ', 'Ralph', 'Reed', 'Rocko', 'Sandy', 'Shelley', 'Superstar', 'Trinoids', 'Whisper', 'Wobble', 'Zarvox'].sort(),
		);
		// The browser's default (Fred on this Mac) does not win over a good voice.
		expect(MAC_CHROME.find((v) => v.default)?.name).toBe('Fred');
		// Only basic voices: one is still chosen (better than silence).
		expect(best(MAC_CHROME.filter((v) => v.name.startsWith('Eddy')), 'en-US')).toBe('Eddy (English (United States))');
	});

	test('tiers, word boundaries, the hint condition', () => {
		const v = (name: string, local = true, uri = name): VoiceLike => ({ name, lang: 'en-US', localService: local, default: false, voiceURI: uri });
		expect(voiceTier(v('Google US English', false))).toBe('natural');
		expect(voiceTier(v('Microsoft Aria Online (Natural) - English (United States)', false))).toBe('natural');
		expect(voiceTier(v('Ava (Premium)'))).toBe('natural');
		expect(voiceTier(v('Ava', true, 'com.apple.voice.premium.en-US.Ava'))).toBe('natural');
		expect(voiceTier(v('Zoe (Enhanced)'))).toBe('enhanced');
		expect(voiceTier(v('婷婷（优化音质）'))).toBe('enhanced');
		expect(voiceTier(v('Samantha'))).toBe('standard');
		expect(voiceTier(v('Eddy (English (US))'))).toBe('basic');
		expect(voiceTier(v('Victor', true, 'com.apple.eloquence.en-US.Victor'))).toBe('basic');
		expect(voiceTier(v('Superstar'))).toBe('basic');
		expect(reportsBoundaries(v('Google US English', false))).toBe(false);
		expect(reportsBoundaries(v('Samantha'))).toBe(true);
		expect(reportsBoundaries(v('Microsoft Aria Online (Natural) - English (United States)', false))).toBe(true);
		expect(onlyPlainVoices(rankVoices(MAC_CHROME.filter((x) => x.localService), 'zh-CN'))).toBe(true);
		expect(onlyPlainVoices(rankVoices(MAC_CHROME, 'zh-CN'))).toBe(false);
	});

	test('tags: region and script, Mandarin vs Cantonese; another region only when nothing matches; the person’s choice wins', () => {
		expect(parseTag('zh_CN')).toEqual({ lang: 'cmn', region: 'CN' });
		expect(parseTag('zh-Hant')).toEqual({ lang: 'cmn', region: 'TW' });
		expect(parseTag('zh-Hans-CN')).toEqual({ lang: 'cmn', region: 'CN' });
		expect(parseTag('zh-HK')).toEqual({ lang: 'yue', region: 'HK' });
		expect(parseTag('yue')).toEqual({ lang: 'yue', region: 'HK' });
		expect(parseTag('EN_us')).toEqual({ lang: 'en', region: 'US' });
		expect([languageMatch('zh-TW', 'zh-CN'), languageMatch('yue-HK', 'zh-HK'), languageMatch('zh-CN', 'zh-HK'), languageMatch('en-GB', 'de-DE')]).toEqual([2, 3, 1, 0]);
		// en-AU: no Australian Google voice; Karen (en-AU, local) wins over the other regions.
		expect(best(MAC_CHROME, 'en-AU')).toBe('Karen');
		expect(best(MAC_CHROME.filter((v) => v.lang !== 'en-AU'), 'en-AU')).toBe('Google US English');
		expect(pickVoice(MAC_CHROME, 'zh-CN', 'Tingting')?.voice.name).toBe('Tingting');
		expect(pickVoice(MAC_CHROME, 'zh-CN', 'gone')?.voice.name).toBe(MANDARIN);
		expect(rankVoices([], 'en-US')).toEqual([]);
	});
});
