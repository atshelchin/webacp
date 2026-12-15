// Reading aloud with the computer's voice on WebACP 0.10+ (webacp PROTOCOL.md §3.8): each sentence
// is said as a stream of its own (`_webacp/speech/say`), its PCM pieces put in order and played as one
// WAV clip; the computer's voice is the default there unless the person chose this browser's; a
// language the computer has not installed is asked again without one; a failure says that sentence
// with the browser's voice.
import { afterEach, describe, expect, test } from 'bun:test';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { computerVoice, readsAloudWith, streamsSpeech, voiceHearing } from '../src/chat/device-voice.ts';
import type { DeviceInfo } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { setup, until } from './chat-kit.ts';

let stops: (() => void)[] = [];
afterEach(() => {
	for (const s of stops) s();
	stops = [];
});

async function ready(o: Parameters<typeof setup>[0] = {}) {
	const t = await setup(o);
	stops.push(() => t.hub.stop());
	await t.hub.start();
	const c = t.hub.current.peek() as ConversationImpl;
	await until(() => c.phase.peek() === 'ready', 'prepared');
	return { ...t, c };
}

async function readReply(t: Awaited<ReturnType<typeof ready>>, text: string) {
	await t.c.send(`!say ${text}`);
	const reply = t.c.items.peek().find((i) => i.kind === 'agent')!;
	t.c.readAloud(reply.id);
	await until(() => (t.env.played.length > 0 || t.env.spoken.length > 0) && !t.hub.speaking.peek(), 'read');
}

const wavOf = (src: string) => Buffer.from(src.slice(src.indexOf(',') + 1), 'base64');

describe('the computer’s voice on 0.10+', () => {
	test('who reads: the computer on 0.10+ with speech installed unless the person chose the browser; never without a language', () => {
		const info = (version: string, languages?: string[]): DeviceInfo => ({ version, speech: { engine: 'webacp-speech', ...(languages ? { languages } : {}) } }) as DeviceInfo;
		expect(streamsSpeech(info('0.10.3', ['en']))).toBe(true);
		expect(streamsSpeech(info('0.10.3', []))).toBe(false);
		expect(streamsSpeech(info('0.9.0', ['en']))).toBe(false);
		expect(computerVoice(info('0.10.3', ['en']))).toBe('webacp-speech');
		expect(computerVoice(info('0.10.3', []))).toBeNull();
		expect(readsAloudWith(info('0.10.3', ['en']), 'browser', false)).toBe('computer');
		expect(readsAloudWith(info('0.10.3', ['en']), 'browser', true)).toBe('browser');
		expect(readsAloudWith(info('0.10.3', []), 'computer', true)).toBe('browser');
		// Before 0.7 the computer's voice stays a choice, not the default.
		expect(readsAloudWith({ version: '0.6.0', speech: { engine: 'say' } } as DeviceInfo, 'browser', false)).toBe('browser');
		// It transcribes voice messages again.
		expect(voiceHearing(info('0.10.3', ['en']), false)).toBe('device');
		expect(voiceHearing(info('0.10.3', []), false)).toBe('files');
	});

	test('a reply read aloud: one stream per sentence, its pieces in order, played as WAV clips; not the browser’s voice', async () => {
		const t = await ready({ version: '0.10.3' });
		expect(t.hub.voiceOutChosen.peek()).toBe(false);
		await readReply(t, 'Hello there. How are you today?');
		await until(() => t.env.played.length >= t.state.says.length, 'every part played');
		// As the speaker cuts it (short sentences go together), each part a stream of its own.
		expect(t.state.says.map((p) => p.text).join(' ')).toBe('Hello there. How are you today?');
		expect(t.state.says.every((p) => /^say-\d+$/.test(p.stream) && p.more === false && p.lang?.startsWith('en'))).toBe(true);
		expect(new Set(t.state.says.map((p) => p.stream)).size).toBe(t.state.says.length);
		expect(t.env.played.length).toBe(t.state.says.length);
		expect(t.env.spoken).toEqual([]);
		const wav = wavOf(t.env.played[0]!);
		expect(t.env.played[0]!.startsWith('data:audio/wav;base64,')).toBe(true);
		expect(wav.subarray(0, 4).toString()).toBe('RIFF');
		expect(wav.readUInt32LE(24)).toBe(24000);
		expect(wav.length).toBe(44 + 2 * 2400 * 2);
		// seq 0 first though it came second: its first samples are sin(i / 5), not sin(2i / 5).
		expect(wav.readInt16LE(44 + 2 * 3)).toBe(Math.round(8000 * Math.sin(3 / 5)));
		expect(t.world.conns.flatMap((x) => x.sent('_webacp/speak'))).toEqual([]);
	});

	test('this browser’s voice when the person chose it', async () => {
		const prefs = memoryPrefs();
		prefs.setItem('genui:test:chat.voiceOut', 'browser');
		const t = await ready({ version: '0.10.3', page: { prefs } });
		await readReply(t, 'Hello there. How are you today?');
		expect(t.state.says).toEqual([]);
		expect(t.env.spoken.join(' ')).toContain('Hello there.');
		// Chosen again in the settings: the computer's from now on.
		t.hub.setVoiceOut('computer');
		t.env.spoken.length = 0;
		await readReply(t, 'One more.');
		await until(() => t.state.says.length > 0, 'said by the computer');
	});

	test('a language the computer has not installed: asked again without one (its default voice reads it)', async () => {
		const t = await ready({ version: '0.10.3', languages: ['en'] });
		await readReply(t, '今天天气很好。');
		await until(() => t.env.played.length > 0, 'played');
		expect(t.state.says.length).toBe(1);
		expect(t.state.says[0].lang).toBeUndefined();
		expect(t.env.spoken).toEqual([]);
	});

	test('the computer failing on a sentence: that sentence in the browser’s voice', async () => {
		const t = await ready({ version: '0.10.3', sayFails: true });
		await readReply(t, 'Hello there.');
		await until(() => t.env.spoken.length > 0, 'spoken by the browser');
		expect(t.env.spoken.join(' ')).toContain('Hello there.');
		expect(t.env.played).toEqual([]);
	});

	test('0.10 without a language installed: the browser’s voice, the computer never asked', async () => {
		const t = await ready({ version: '0.10.3', speech: false });
		expect(computerVoice(t.hub.info.peek())).toBeNull();
		await readReply(t, 'Hello there.');
		expect(t.state.says).toEqual([]);
		expect(t.env.spoken.join(' ')).toContain('Hello there.');
	});
});
