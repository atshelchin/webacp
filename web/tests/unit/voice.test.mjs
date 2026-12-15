import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeviceVoice, Mic, Speaker, Sentences, speakable, languageOf } from '../../src/lib/demo/voice/voice.ts';

function install(t, name, value) {
	const old = Object.getOwnPropertyDescriptor(globalThis, name);
	t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
	Object.defineProperty(globalThis, name, { configurable: true, value });
}

test('microphone setup failure releases the stream and audio context before retry', async (t) => {
	let stops = 0;
	let closes = 0;
	const stream = { getTracks: () => [{ stop: () => stops++ }] };
	install(t, 'navigator', { mediaDevices: { getUserMedia: async () => stream } });
	install(t, 'AudioContext', class {
		createMediaStreamSource() { throw new Error('source unavailable'); }
		async close() { closes++; }
	});
	const mic = new Mic();
	await assert.rejects(mic.open(), /source unavailable/);
	assert.equal(mic.stream, null);
	mic.close();
	assert.equal(stops, 1);
	assert.equal(closes, 1);
});

test('disposing speech stops scheduled audio and ignores late PCM', async (t) => {
	const events = [];
	install(t, 'AudioContext', class {
		currentTime = 0;
		async resume() {}
		async close() { events.push('closed'); }
		createBuffer(_, size, rate) {
			return { duration: size / rate, getChannelData: () => new Float32Array(size) };
		}
		createBufferSource() {
			return { connect() {}, start: () => events.push('started'), stop: () => events.push('stopped') };
		}
	});
	const voice = new DeviceVoice(async (method) => events.push(method));
	await voice.say('reply', 'Hello.', true);
	const play = () => voice.notify('_webacp/speech/audio', { stream: 'reply', data: 'AAAAAA==', rate: 16000 });
	play();
	voice.notify('_webacp/speech/done', { stream: 'reply' });
	assert.ok(voice.busy, 'the device finished but playback still has audio scheduled');
	voice.dispose();
	play();
	assert.equal(voice.busy, false);
	assert.deepEqual(events, ['_webacp/speech/say', 'started', 'stopped', '_webacp/speech/stop', 'closed']);
});

test('a late speech failure cannot finish a newer reading with the same stream id', async () => {
	const first = Promise.withResolvers();
	let call = 0;
	const voice = new DeviceVoice(async () => ++call === 1 ? first.promise : undefined);
	const old = voice.say('reply', 'First.', true);
	voice.stop();
	await voice.say('reply', 'Replay.', true);
	first.reject(new Error('old request failed'));
	await assert.rejects(old, /old request failed/);
	assert.ok(voice.busy);
	voice.notify('_webacp/speech/done', { stream: 'reply' });
	assert.equal(voice.busy, false);
});

test('speech skips demo figures and incomplete code fences without repeating a spoken clause', () => {
	assert.equal(languageOf('你好，朋友'), 'zh-CN');
	assert.equal(speakable('See {{fig-12}} [the result](https://example.org).'), 'See the result.');
	const sentences = new Sentences();
	const first = 'The first clause, ';
	assert.deepEqual(sentences.take(first), ['The first clause,']);
	assert.deepEqual(sentences.take(first + '```hidden!'), []);
	assert.deepEqual(sentences.take(first + '```hidden!``` {{fig-1}} the end.', true), ['the end.']);
	sentences.reset();
	assert.deepEqual(sentences.take(first), ['The first clause,']);
});

test('a failed device voice reports the error and falls back in order, never after Stop', async (t) => {
	const events = [];
	const speechSynthesis = {
		getVoices: () => [],
		cancel() {},
		speak(utterance) {
			events.push(utterance.text);
			utterance.onend();
		}
	};
	install(t, 'window', { speechSynthesis });
	install(t, 'speechSynthesis', speechSynthesis);
	install(t, 'SpeechSynthesisUtterance', class { constructor(text) { this.text = text; } });
	const speaker = new Speaker(async () => { throw new Error('offline'); });
	speaker.onerror = (error) => events.push(error);
	speaker.say('第一句');
	speaker.say('第二句');
	await new Promise(setImmediate);
	assert.deepEqual(events, ['offline', 'offline', '第一句', '第二句']);
	assert.equal(speaker.busy, false);
	speaker.say('已取消');
	speaker.stop();
	await new Promise(setImmediate);
	assert.ok(!events.includes('已取消'));
	assert.equal(speaker.busy, false);
});
