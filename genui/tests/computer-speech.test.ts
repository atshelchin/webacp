// Speech on the computer (Settings → Voice): its languages and voices from `_webacp/speech/info`,
// installing one with `_webacp/speech/progress` along the way, and the voice chosen per language
// going out with every call and every reading.
import { describe, expect, test } from 'bun:test';
import { parseSpeechInfo, voicesByModel } from '../src/chat/computer-speech.ts';
import { fakeMic, until } from './chat-kit.ts';
import { chatFixture } from './chat-fixture.ts';

const { ready } = chatFixture('online');

const INFO = {
	engine: 'webacp-speech',
	installed: ['zh', 'en'],
	computer: 'zh',
	computerLanguages: ['zh', 'en'],
	installing: [],
	languages: {
		ru: { name: 'Русский', installed: false, download: 1_072_000_000, voices: [] },
		en: { name: 'English', installed: true, download: 0, voice: 'pocket-en:alba', recognizer: 'Parakeet', voices: [{ id: 'pocket-en:alba', name: 'Alba', model: 'Pocket' }] },
		zh: {
			name: '普通话',
			installed: true,
			download: 0,
			voice: 'moss-nano:Junhao',
			recognizer: 'SenseVoice Small',
			voices: [
				{ id: 'moss-nano:Junhao', name: 'Junhao', gender: 'male', model: 'MOSS Nano' },
				{ id: 'moss-nano:Lingyu', name: 'Lingyu', gender: 'female', model: 'MOSS Nano' },
				{ id: 'kokoro:zf_xiaobei', name: 'Xiaobei', gender: 'female', model: 'Kokoro' },
			],
		},
		'bad lang': { name: 'x', installed: true },
	},
};

describe('the computer’s languages and voices', () => {
	test('read and checked: installed first, the computer’s own language on top; voices by model', () => {
		const speech = parseSpeechInfo(INFO)!;
		expect(speech.languages.map((l) => l.code)).toEqual(['zh', 'en', 'ru']);
		expect(speech.languages[0]).toMatchObject({ own: true, installed: true, recognizer: 'SenseVoice Small', voice: 'moss-nano:Junhao' });
		expect(speech.languages[2]).toMatchObject({ installed: false, download: 1_072_000_000 });
		expect(voicesByModel(speech.languages[0]!.voices).map(([m, v]) => [m, v.length])).toEqual([['MOSS Nano', 2], ['Kokoro', 1]]);
		expect(parseSpeechInfo({ languages: 'no' })).toBeNull();
		expect(parseSpeechInfo(null)).toBeNull();
	});

	test('installing a language: its progress shows while it downloads, then it is installed', async () => {
		const { hub, world } = await ready({ calls: true });
		let info = structuredClone(INFO);
		world.handlers['_webacp/speech/info'] = () => info;
		world.handlers['_webacp/speech/install'] = async (p, conn) => {
			expect(p).toEqual({ langs: ['ru'] });
			await conn.emit({ jsonrpc: '2.0', method: '_webacp/speech/progress', params: { lang: 'ru', done: 500, total: 1000 } });
			await Bun.sleep(40);
			info = { ...info, installed: [...info.installed, 'ru'], languages: { ...info.languages, ru: { ...info.languages.ru, installed: true, voice: 'piper:irina', voices: [{ id: 'piper:irina', name: 'Irina', model: 'Piper' }] } as any } };
			return { installed: ['ru'] };
		};
		await hub.loadComputerSpeech();
		expect(hub.computerSpeech.peek()?.languages.find((l) => l.code === 'ru')?.installed).toBe(false);
		const done = hub.installSpeech('ru');
		await until(() => hub.computerSpeech.peek()?.installing.some((i) => i.lang === 'ru' && i.done === 500 && i.total === 1000), 'the progress');
		await done;
		expect(hub.computerSpeech.peek()?.installing).toEqual([]);
		expect(hub.computerSpeech.peek()?.languages.find((l) => l.code === 'ru')).toMatchObject({ installed: true, voice: 'piper:irina' });
	});

	test('the voice chosen for a language goes out with a call, and is kept', async () => {
		const { c, hub, state } = await ready({ calls: true });
		hub.setComputerVoice('zh', 'moss-nano:Lingyu');
		await c.startCall({ pause: 1.5, endOn: 'pause' });
		expect(state.voiceCalls.find((x) => x.method === 'call')?.params.voices).toEqual({ zh: 'moss-nano:Lingyu' });
		expect(JSON.parse(hub.env.prefs.getItem(hub.key('computerVoices'))!)).toEqual({ zh: 'moss-nano:Lingyu' });
	});

	test('cutting in by a name (the agent’s unless one is set) or only by a tap goes out with the call; cue sounds can be off', async () => {
		const { c, hub, state } = await ready({ calls: true });
		c.env.openMic = async () => fakeMic();
		c.env.callPlayer = async () => ({ busy: false, play() {}, playing: () => null, duck() {}, flush() {}, close() {} });
		const sent = () => state.voiceCalls.filter((x) => x.method === 'call').at(-1)?.params;
		hub.setCallCutIn('wake');
		await c.voice.converse(true);
		await until(() => sent()?.wakeWord === c.agentName.peek() && !!c.agentName.peek(), 'the call, with the agent’s name');
		expect(sent()).toMatchObject({ bargeIn: 'wake' });
		hub.setCallWakeWord('小助手, helper');
		await until(() => sent()?.wakeWord === '小助手, helper', 'retuned with the name');
		hub.setCallCutIn('tap');
		await until(() => sent()?.bargeIn === 'tap' && sent()?.wakeWord === undefined, 'retuned to tap');
		hub.setCallCutIn('natural');
		await until(() => sent()?.bargeIn === undefined, 'back to the default');
		hub.setCallCues(false);
		expect(hub.env.prefs.getItem(hub.key('voiceCues'))).toBe('off');
		await c.voice.converse(false);
	});
});
