// The speaker's progress (src/chat/voice.ts) on a hand-driven clock: browser
// speech with word-boundary events (a mocked speechSynthesis), a remote voice
// that fires none (estimated, then a remote failure falls back to a local voice),
// the computer's clips with and without word timings; the controls; and the
// page-wide read-along (src/chat/read-along.ts) feeding a streaming reply.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { ReadAlong, pageLanguage } from '../src/chat/read-along.ts';
import type { AudioOut, PlayOptions } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { Speaker, type SpeechProgress, browserAudioOut } from '../src/chat/voice.ts';
import { signal } from '../src/signal.ts';
import { MAC_CHROME } from './voice-fixtures.ts';

function clock() {
	let now = 1000;
	const frames = new Set<() => void>();
	return {
		now: () => now,
		frame(fn: () => void) {
			frames.add(fn);
			return () => void frames.delete(fn);
		},
		/** Advances time by `ms`, one frame per 16 ms. */
		step(ms: number) {
			for (let t = 0; t < ms; t += 16) {
				now += 16;
				const run = [...frames];
				frames.clear();
				for (const f of run) f();
			}
		},
	};
}
const until = async (fn: () => boolean, ms = 2000) => {
	const end = Date.now() + ms;
	while (!fn()) {
		if (Date.now() > end) throw new Error('timed out');
		await new Promise((r) => setTimeout(r, 2));
	}
};
const words = (events: SpeechProgress[]) => events.filter((e) => e.unit >= 0).map((e) => `${e.edge === 'start' ? '+' : '-'}${e.segment.text.slice(e.start, e.end)}:${e.source}`);

// ---- a mocked speechSynthesis ----------------------------------------------------------------
class FakeUtterance {
	lang = '';
	voice: { name: string } | null = null;
	rate = 1;
	onstart: (() => void) | null = null;
	onend: (() => void) | null = null;
	onerror: ((e: { error: string }) => void) | null = null;
	onboundary: ((e: { name: string; charIndex: number; charLength?: number }) => void) | null = null;
	constructor(readonly text: string) {}
}
function mockSynth(behave: (u: FakeUtterance) => void) {
	const said: FakeUtterance[] = [];
	let current: FakeUtterance | null = null;
	const synth = {
		getVoices: () => MAC_CHROME,
		addEventListener() {},
		removeEventListener() {},
		speak(u: FakeUtterance) {
			said.push(u);
			current = u;
			if (u.text) behave(u);
		},
		cancel() {
			const u = current;
			current = null;
			u?.onerror?.({ error: 'interrupted' });
		},
	};
	(globalThis as any).speechSynthesis = synth;
	(globalThis as any).SpeechSynthesisUtterance = FakeUtterance;
	return said;
}
afterEach(() => {
	delete (globalThis as any).speechSynthesis;
	delete (globalThis as any).SpeechSynthesisUtterance;
});

describe('browser speech', () => {
	test('a late boundary cannot move the highlight back to a finished sentence', async () => {
		const said = mockSynth((u) => u.onstart?.());
		const speaker = new Speaker(browserAudioOut(() => 'en-US'), clock());
		const events: SpeechProgress[] = [];
		speaker.onprogress = (p) => void events.push(p);
		speaker.load([{ text: 'First sentence.' }, { text: 'Second sentence.' }]);
		speaker.play();
		await until(() => said.length === 1);
		said[0]!.onend?.();
		await until(() => said.length === 2);
		said[0]!.onboundary?.({ name: 'word', charIndex: 6 });
		expect(events.at(-1)?.segment.text).toBe('Second sentence.');
		speaker.stop();
	});

	test('after a real word boundary, the browser voice no longer polls each frame', async () => {
		const said = mockSynth((u) => u.onstart?.());
		const c = clock();
		const frames = spyOn(c, 'frame');
		const speaker = new Speaker(browserAudioOut(() => 'en-US'), c);
		speaker.voiceFor = () => 'Samantha';
		speaker.say('The long sentence.');
		await until(() => said.length === 1);
		said[0]!.onboundary?.({ name: 'word', charIndex: 0 });
		c.step(1600);
		speaker.stop();
		expect(frames.mock.calls.length).toBeLessThanOrEqual(1);
	});

	test('resuming from a word reports only what is spoken again', async () => {
		const said = mockSynth((u) => u.onstart?.());
		const speaker = new Speaker(browserAudioOut(() => 'en-US'), clock());
		const events: SpeechProgress[] = [];
		speaker.onprogress = (p) => void events.push(p);
		speaker.say('One two three four.');
		await until(() => said.length === 1);
		said[0]!.onboundary?.({ name: 'word', charIndex: 8 });
		speaker.pause();
		events.length = 0;
		speaker.resume();
		await until(() => said.length === 2);
		expect(said[1]!.text).toBe('three four.');
		said[1]!.onboundary?.({ name: 'word', charIndex: 0 });
		expect(events.filter((p) => p.unit >= 0).map((p) => p.unit)).toEqual([2]);
		speaker.stop();
	});

	test('stop while voices load or before a local fallback silences only the cancelled speech', async () => {
		const said = mockSynth((u) => {
			if (u.text === 'New sentence.' && u.voice?.name.startsWith('Google')) {
				u.onerror?.({ error: 'network' });
				speaker.stop();
			} else u.onend?.();
		});
		const speaker = new Speaker(browserAudioOut(() => 'en-US'), clock());
		speaker.say('Old sentence.');
		speaker.stop();
		await speaker.sample('New sentence.', 'en-US', null);
		expect(said.map((u) => [u.text, u.voice?.name])).toEqual([['New sentence.', 'Google US English']]);
	});

	test('a local voice with word boundaries: sentence, then each word start/end in order, from the events', async () => {
		const said = mockSynth((u) => {
			setTimeout(() => {
				u.onstart?.();
				const marks = [...u.text.matchAll(/\S+/g)];
				marks.forEach((m, i) => setTimeout(() => u.onboundary?.({ name: 'word', charIndex: m.index!, charLength: m[0].length }), 5 + i * 5));
				setTimeout(() => u.onend?.(), 10 + marks.length * 5);
			}, 1);
		});
		const c = clock();
		const speaker = new Speaker(browserAudioOut(() => 'en-US'), c);
		const events: SpeechProgress[] = [];
		speaker.onprogress = (p) => void events.push(p);
		speaker.voiceFor = (lang) => (lang === 'en-US' ? 'Samantha' : null);
		speaker.say('Hello there, my friend.');
		await until(() => !speaker.busy);
		expect(said[0]!.voice?.name).toBe('Samantha');
		expect(said[0]!.lang).toBe('en-US');
		expect(events[0]).toMatchObject({ unit: -1, edge: 'start', source: 'sentence' });
		expect(words(events)).toEqual(['+Hello:boundary', '-Hello:boundary', '+there:boundary', '-there:boundary', '+my:boundary', '-my:boundary', '+friend:boundary', '-friend:boundary']);
	});

	test('a remote voice (no boundaries): words estimated from the time since it started, in order; a pace learnt', async () => {
		let utter: FakeUtterance | null = null;
		const said = mockSynth((u) => void (utter = u));
		const c = clock();
		const speaker = new Speaker(browserAudioOut(() => 'zh-CN'), c);
		const events: SpeechProgress[] = [];
		speaker.onprogress = (p) => void events.push(p);
		speaker.say('我们今天学习中文。');
		await until(() => !!utter);
		expect(said[0]!.voice?.name).toBe('Google 普通话（中国大陆）');
		utter!.onstart!();
		c.step(400);
		expect(words(events)).toEqual(['+我们:estimate']);
		c.step(2000);
		expect(words(events)).toEqual(['+我们:estimate', '-我们:estimate', '+今天:estimate', '-今天:estimate', '+学习:estimate', '-学习:estimate', '+中文:estimate']);
		utter!.onend!();
		await until(() => !speaker.busy);
		expect(words(events).at(-1)).toBe('-中文:estimate');
	});

	test('a remote voice that fails (network) is retried with the best local voice', async () => {
		const said = mockSynth((u) => {
			setTimeout(() => (u.voice?.name.startsWith('Google') ? u.onerror?.({ error: 'network' }) : u.onend?.()), 1);
		});
		const speaker = new Speaker(browserAudioOut(() => 'en-US'), clock());
		speaker.say('Good morning.');
		await until(() => !speaker.busy);
		expect(said.map((u) => u.voice?.name)).toEqual(['Google US English', 'Samantha']);
	});

	test('mixed text: each sentence in its own language and voice', async () => {
		const said = mockSynth((u) => setTimeout(() => u.onend?.(), 1));
		const speaker = new Speaker(browserAudioOut(() => 'zh-CN'), clock());
		speaker.language = () => 'zh-CN';
		speaker.append([{ text: '跟我读。' }, { text: 'I eat an apple every day.' }]);
		speaker.play(0);
		await until(() => said.length === 2 && !speaker.busy);
		expect(said.map((u) => [u.lang, u.voice?.name])).toEqual([
			['zh-CN', 'Google 普通话（中国大陆）'],
			['en-US', 'Google US English'],
		]);
	});
});

// ---- the computer's clips ---------------------------------------------------------------------
function fakeOut(o: { align?: AudioOut['align'] } = {}) {
	const log: string[] = [];
	let finish: (() => void) | null = null;
	let options: PlayOptions | undefined;
	const out: AudioOut = {
		play(src, opts) {
			log.push(`play ${src.slice(-8)} @${opts?.rate ?? 1}`);
			options = opts;
			return new Promise<void>((resolve) => {
				finish = () => {
					finish = null;
					resolve();
				};
			});
		},
		speak: async (text) => void log.push(`speak ${text}`),
		stop() {
			log.push('stop');
			finish?.();
		},
		unlock() {},
		pause: () => void log.push('pause'),
		resume: () => void log.push('resume'),
		setRate: (r) => void log.push(`rate ${r}`),
		...(o.align ? { align: o.align } : {}),
	};
	return {
		out,
		log,
		/** Starts the clip: its clock reads `t()`. */
		start(t: () => number, duration: number) {
			options?.onstart?.(t, duration);
		},
		end: () => finish?.(),
		get playing() {
			return !!finish;
		},
	};
}
const b64 = (s: string) => btoa(s);

describe('the computer’s clips', () => {
	test('only a played clip without word timings needs decoding for alignment, once even on replay', async () => {
		const f = fakeOut({ align: async () => null });
		const speaker = new Speaker(f.out, clock());
		speaker.synth = async (text) => ({ mimeType: 'audio/wav', data: b64(text), words: text === 'Two' ? [{ text, start: 0, end: 1 }] : undefined });
		const decode = spyOn(globalThis, 'atob');
		try {
			speaker.load([{ text: 'One' }, { text: 'Two' }, { text: 'Three' }]);
			speaker.play();
			await until(() => f.playing);
			speaker.replay();
			await until(() => f.playing);
			speaker.next();
			await until(() => f.playing);
			expect(decode.mock.calls.map(([data]) => data)).toEqual([b64('One')]);
		} finally {
			decode.mockRestore();
			speaker.stop();
		}
	});

	test('jumping into a long list only segments the sentence being read', () => {
		const f = fakeOut();
		const speaker = new Speaker(f.out, clock());
		const segments = Array.from({ length: 5000 }, (_, index) => ({ lang: 'en-US', text: `We read the next few words of the message number ${index}.` }));
		const segment = spyOn(Intl.Segmenter.prototype, 'segment');
		try {
			speaker.load(segments);
			speaker.play(4999);
			expect(f.log.at(-1)).toBe(`speak ${segments[4999]!.text}`);
			expect(segment).toHaveBeenCalledTimes(1);
		} finally {
			segment.mockRestore();
			speaker.stop();
		}
	});

	test('a failure after stop does not report a speech error or speak the cancelled sentence', async () => {
		const f = fakeOut();
		const speaker = new Speaker(f.out, clock());
		const errors: string[] = [];
		speaker.onerror = (error) => void errors.push(error);
		let fail!: () => void;
		speaker.synth = () => new Promise((_, reject) => fail = () => reject(new Error('old voice')));
		speaker.say('Old sentence.');
		speaker.stop();
		fail();
		await Bun.sleep(0);
		expect(errors).toEqual([]);
		expect(f.log).not.toContain('speak Old sentence.');
	});

	test('with word timings from the computer: units follow the clip’s clock exactly', async () => {
		const f = fakeOut();
		const c = clock();
		const speaker = new Speaker(f.out, c);
		const events: SpeechProgress[] = [];
		speaker.onprogress = (p) => void events.push(p);
		speaker.synth = async (text) => ({ mimeType: 'audio/wav', data: b64(text), words: [{ text: 'I', start: 0.1, end: 0.2 }, { text: 'eat', start: 0.3, end: 0.5 }, { text: 'apples', start: 0.6, end: 1.1 }] });
		speaker.say('I eat apples.');
		await until(() => f.playing);
		let t = 0;
		f.start(() => t, 1.3);
		c.step(16);
		expect(words(events)).toEqual([]);
		t = 0.35;
		c.step(16);
		expect(words(events)).toEqual(['+I:words', '-I:words', '+eat:words']);
		t = 0.9;
		c.step(16);
		expect(words(events).at(-1)).toBe('+apples:words');
		f.end();
		await until(() => !speaker.busy);
		expect(words(events).at(-1)).toBe('-apples:words');
	});

	test('without word timings: sentence-level at once, word timings once the audio is fitted', async () => {
		let fitted: (v: any) => void = () => {};
		const f = fakeOut({ align: () => new Promise((r) => (fitted = r)) });
		const c = clock();
		const speaker = new Speaker(f.out, c);
		const events: SpeechProgress[] = [];
		speaker.onprogress = (p) => void events.push(p);
		speaker.synth = async (text) => ({ mimeType: 'audio/wav', data: b64(text) });
		speaker.say('I eat apples.');
		await until(() => f.playing);
		let t = 0.4;
		f.start(() => t, 1.3);
		c.step(48);
		expect(events.map((e) => e.unit)).toEqual([-1]); // playing, the sentence shown, no word yet
		fitted({ method: 'audio', timings: [{ start: 0.1, end: 0.2 }, { start: 0.3, end: 0.5 }, { start: 0.6, end: 1.1 }] });
		await Bun.sleep(1);
		c.step(16);
		expect(words(events)).toEqual(['+I:audio', '-I:audio', '+eat:audio']);
		t = 0.7;
		c.step(16);
		expect(words(events).slice(-2)).toEqual(['-eat:audio', '+apples:audio']);
		f.end();
		await until(() => !speaker.busy);
	});

	test('no aligner (or it gave up): spread over the clip’s length; a failed clip is said by the browser', async () => {
		const f = fakeOut();
		const c = clock();
		const speaker = new Speaker(f.out, c);
		const events: SpeechProgress[] = [];
		speaker.onprogress = (p) => void events.push(p);
		speaker.synth = async (text) => {
			if (text.startsWith('Bad')) throw new Error('no voice');
			return { mimeType: 'audio/wav', data: b64(text) };
		};
		const errors: string[] = [];
		speaker.onerror = (e) => void errors.push(e);
		speaker.append([{ text: 'One two three four.' }, { text: 'Bad clip.' }]);
		speaker.play(0);
		await until(() => f.playing);
		let t = 0;
		f.start(() => t, 2);
		t = 1.9;
		c.step(16);
		// Near the end of 2 s: the last of four units; those passed in between still start and end.
		expect(words(events)).toEqual(['+One:estimate', '-One:estimate', '+two:estimate', '-two:estimate', '+three:estimate', '-three:estimate', '+four:estimate']);
		t = 0.1;
		c.step(16);
		expect(words(events).slice(-2)).toEqual(['-four:estimate', '+One:estimate']);
		f.end();
		await until(() => !speaker.busy);
		expect(f.log).toContain('speak Bad clip.');
		expect(errors).toEqual(['no voice']);
	});

	test('controls: pause / resume hold the clip; next, prev, loop; speed changes the playing clip', async () => {
		const f = fakeOut();
		const c = clock();
		const speaker = new Speaker(f.out, c);
		const states: string[] = [];
		speaker.onstate = (s) => void states.push(`${s.status}:${s.at}`);
		speaker.synth = async (text) => ({ mimeType: 'audio/wav', data: b64(text) });
		speaker.append([{ text: 'First one.' }, { text: 'Second one.' }, { text: 'Third one.' }]);
		speaker.play(0);
		await until(() => f.playing);
		let t = 0;
		f.start(() => t, 1);
		speaker.pause();
		expect(speaker.state.status).toBe('paused');
		expect(f.log.at(-1)).toBe('pause');
		speaker.setRate(1.25);
		expect(f.log.at(-1)).toBe('rate 1.25');
		speaker.resume();
		expect(f.log.at(-1)).toBe('resume');
		expect(speaker.state.status).toBe('playing');
		speaker.setRate(1.5);
		expect(f.log.at(-1)).toBe('rate 1.5');
		speaker.next();
		await until(() => speaker.state.at === 1 && f.playing);
		expect(f.log.filter((l) => l.startsWith('play')).at(-1)).toBe(`play ${b64('Second one.').slice(-8)} @1.5`);
		speaker.setLoop(true);
		f.end();
		await until(() => f.playing);
		expect(speaker.state.at).toBe(1); // looped
		speaker.setLoop(false);
		speaker.prev();
		await until(() => speaker.state.at === 0 && f.playing);
		speaker.stop();
		expect(speaker.state).toMatchObject({ status: 'idle', count: 0 });
	});

	test('a list that grows while it plays (a streaming reply) waits for more, then ends when closed; every new sentence is reported', async () => {
		const f = fakeOut();
		const speaker = new Speaker(f.out, clock());
		const ats: number[] = [];
		speaker.onstate = (s) => void (ats.at(-1) !== s.at && ats.push(s.at));
		speaker.synth = async (text) => ({ mimeType: 'audio/wav', data: b64(text) });
		speaker.append([{ text: 'First.' }], true);
		speaker.play(0);
		await until(() => f.playing);
		f.end();
		await until(() => speaker.state.status === 'waiting');
		expect(speaker.speaking).toBe(false);
		speaker.append([{ text: 'Second.' }]);
		await until(() => f.playing && speaker.state.at === 1);
		speaker.close();
		f.end();
		await until(() => speaker.state.status === 'idle');
		expect(ats).toEqual([0, 1, 0]); // the player's "k of n" moved with the reading (then reset)
	});

	test('pause while waiting for a streaming sentence holds it until play, including after close', async () => {
		const { ra, speaker, f, speakingId } = readAlong();
		ra.stream(4, 'One.', false);
		expect(speaker.state.status).toBe('waiting');
		ra.toggle();
		expect(speaker.state.status).toBe('paused');
		ra.register(4, { painted: () => 'One. Two.', segments: () => ['One.', 'Two.'].map((text, index) => ({ text, index, item: 4 })) });
		ra.stream(4, 'One. Two.', true);
		expect(speaker.state).toMatchObject({ status: 'paused', count: 2 });
		expect(f.playing).toBe(false);
		ra.toggle();
		await until(() => f.playing);
		expect(ra.progress.peek()?.segment.text).toBe('One.');
		ra.stop();
		expect(speakingId.peek()).toBe(0);
	});

	test('a word tapped while paused moves the cursor to its sentence (reported)', async () => {
		const f = fakeOut();
		const speaker = new Speaker(f.out, clock());
		speaker.synth = async (text) => ({ mimeType: 'audio/wav', data: b64(text) });
		speaker.append([{ text: 'First one.' }, { text: 'Second one here.' }]);
		speaker.play(0);
		await until(() => f.playing);
		speaker.pause();
		const states: string[] = [];
		speaker.onstate = (s) => void states.push(`${s.status}:${s.at}`);
		void speaker.word(1, 1);
		expect(states).toEqual(['paused:1']);
		speaker.stop();
	});
});

// ---- the page-wide read-along ---------------------------------------------------------------------
function readAlong() {
	const f = fakeOut();
	const speaker = new Speaker(f.out, clock());
	speaker.synth = async (text) => ({ mimeType: 'audio/wav', data: b64(text) });
	const speakingId = signal(0);
	const ra = new ReadAlong(speaker, { prefs: memoryPrefs(), key: (n) => `t.${n}`, speakingId, language: () => 'en-US' });
	return { f, speaker, speakingId, ra };
}

describe('read-along', () => {
	test('chunks arriving before the next paint do not rescan the previous view', () => {
		const { ra, speaker } = readAlong();
		let painted = 'First. Next';
		const source = { painted: () => painted, segments: () => [{ text: 'First.' }, { text: painted.slice(7) }] };
		const reads = spyOn(source, 'segments');
		ra.register(5, source);
		ra.stream(5, painted, false);
		let text = painted;
		for (let i = 0; i < 100; i++) ra.stream(5, text += ' word', false);
		ra.stream(5, text, true);
		expect(speaker.segments.map((s) => s.text)).toEqual(['First.']);
		painted = text;
		ra.changed(5);
		expect(speaker.segments.map((s) => s.text)).toEqual(['First.', text.slice(7)]);
		expect(reads).toHaveBeenCalledTimes(2);
		ra.stop();
	});

	test('a reply with only skipped blocks does not leave an empty player', () => {
		const { ra, speakingId } = readAlong();
		const code = '    print(42)';
		ra.register(5, { painted: () => code, segments: () => [] });
		ra.start(5, code);
		expect(speakingId.peek()).toBe(0);
	});

	test('a late view cannot restart a voice reply stopped directly on the speaker', () => {
		const { ra, speaker } = readAlong();
		ra.stream(5, 'One. Two.', false);
		speaker.stop();
		ra.register(5, { painted: () => 'One. Two.', segments: () => [{ text: 'One.' }, { text: 'Two.' }] });
		expect(speaker.state).toMatchObject({ status: 'idle', count: 0 });
	});

	test('a tool before the view arrives keeps the sentence before it in the playlist', () => {
		const { ra, speaker } = readAlong();
		ra.stream(5, 'Before.', false);
		ra.stream(6, 'After.', true);
		expect(speaker.segments.map((s) => s.text)).toEqual(['Before.', 'After.']);
		ra.stop();
	});

	test('a tool cannot overtake the previous view’s final paint or read hidden blocks', async () => {
		const { f, ra, speaker, speakingId } = readAlong();
		let painted = 'One. Sec';
		let visible = ['One.', 'Sec'];
		ra.register(5, { painted: () => painted, segments: () => visible.map((text, index) => ({ text, index, item: 5 })) });
		ra.stream(5, painted, false);
		const final = 'One. Second.\n\n    hidden';
		ra.stream(5, final, false);
		ra.stream(6, 'After.', true);
		expect(speaker.segments.map((s) => s.text)).toEqual(['One.']);
		painted = final;
		visible = ['One.', 'Second.'];
		ra.changed(5);
		ra.changed(5);
		expect(speaker.segments.map((s) => s.text)).toEqual(['One.', 'Second.', 'After.']);
		for (const id of [5, 5, 6]) {
			await until(() => f.playing);
			expect(speakingId.peek()).toBe(id);
			f.end();
		}
		await until(() => speaker.state.status === 'idle');
		expect(speakingId.peek()).toBe(0);
	});

	test('unmounting a streaming view finishes only unread text, keeping an open code fence hidden', async () => {
		const { f, ra, speaker, speakingId } = readAlong();
		const painted = 'One.\n\n    secret\n\nTwo.\n```js\n';
		const off = ra.register(5, { painted: () => painted, segments: () => ['One.', 'Two.'].map((text, index) => ({ text, index, item: 5 })) });
		ra.stream(5, painted, false);
		off();
		ra.stream(5, painted + 'hidden\n```\nThree.', true);
		expect(speaker.segments.map((s) => s.text).join(' ')).toBe('One. Two. Three.');
		for (const _ of speaker.segments) {
			await until(() => f.playing);
			f.end();
		}
		await until(() => speaker.state.status === 'idle');
		expect(speakingId.peek()).toBe(0);
	});

	test('removing a skipped view after the turn ends closes the waiting player', () => {
		const { ra, speaker, speakingId } = readAlong();
		const off = ra.register(5, { painted: () => '    hidden', segments: () => [] });
		ra.stream(5, '    hidden', false);
		ra.stream(5, '    hidden\n    still hidden', true);
		off();
		expect(speaker.state).toMatchObject({ status: 'idle', count: 0 });
		expect(speakingId.peek()).toBe(0);
	});

	test('once the gist is full, streaming the rest does not read the view again', () => {
		const { ra, speaker } = readAlong();
		let reads = 0;
		ra.register(5, { painted: () => 'One. Two.', segments: () => {
			reads++;
			return [{ text: 'One.' }, { text: 'Two.' }];
		} });
		ra.stream(5, 'One. Two.', false, 4);
		for (let i = 0; i < 100; i++) ra.changed(5);
		ra.stream(5, 'One. Two.', true);
		expect(speaker.segments.map((s) => s.text)).toEqual(['One.']);
		expect(reads).toBe(1);
		ra.stop();
	});

	test('a tap reads what the view shows, sentence by sentence; the item is marked; stop clears it', async () => {
		const { f, speaker, speakingId, ra } = readAlong();
		const shown = ['Hello there.', 'How are you?'];
		ra.register(5, { painted: () => 'Hello there. How are you?', segments: () => shown.map((text, index) => ({ text, item: 5, index })) });
		ra.start(5, 'Hello there. How are you?');
		expect(speakingId.peek()).toBe(5);
		expect(speaker.segments.map((s) => s.text)).toEqual(shown);
		await until(() => f.playing);
		ra.playFrom(5, 1);
		await until(() => speaker.state.at === 1 && f.playing);
		ra.stop();
		expect(speakingId.peek()).toBe(0);
	});

	test('a voice reply streaming: only finished sentences are fed, the last once the view painted the final text; the gist budget holds', async () => {
		const { f, speaker, speakingId, ra } = readAlong();
		let painted = 'One.';
		let shown = ['One.'];
		ra.register(9, { painted: () => painted, segments: () => shown.map((text, index) => ({ text, item: 9, index })) });
		ra.stream(9, 'One.', false, 30);
		expect(speaker.segments.length).toBe(0); // "One." may still grow
		expect(speaker.state.status).toBe('waiting');
		expect(speakingId.peek()).toBe(9);
		painted = 'One. Two two.';
		shown = ['One.', 'Two two.'];
		ra.changed(9);
		expect(speaker.segments.map((s) => s.text)).toEqual(['One.']);
		await until(() => f.playing);
		ra.stream(9, 'One. Two two. Three three three. Four four four four.', true, 30);
		// The view has not painted the final text yet: nothing more is final.
		expect(speaker.segments.map((s) => s.text)).toEqual(['One.']);
		painted = 'One. Two two. Three three three. Four four four four.';
		shown = ['One.', 'Two two.', 'Three three three.', 'Four four four four.'];
		ra.changed(9);
		// 30 characters: "One." + "Two two." + "Three three three." reach it.
		expect(speaker.segments.map((s) => s.text)).toEqual(['One.', 'Two two.', 'Three three three.']);
		f.end();
		await until(() => speaker.state.at === 1 && f.playing);
		f.end();
		await until(() => speaker.state.at === 2 && f.playing);
		f.end();
		await until(() => speaker.state.status === 'idle');
		expect(speakingId.peek()).toBe(0);
	});

	test('no view for the reply: read from the Markdown (no highlight) after a short wait', async () => {
		const { speaker, ra } = readAlong();
		ra.stream(3, 'Hello there, my friend. How are', false);
		expect(speaker.segments.length).toBe(0);
		await until(() => speaker.segments.length > 0, 1000);
		expect(speaker.segments.map((s) => s.text)).toEqual(['Hello there,', 'my friend.']);
		ra.stop();
	});

	test('say (a block\'s speak action): the person\'s voice for its language, no reply (no item, no highlight), done once at its end; stopped by reading a reply; can it speak at all', async () => {
		let end: (() => void) | null = null;
		const said = mockSynth((u) => void (end = () => u.onend?.()));
		const out = browserAudioOut(() => 'en-US');
		const speaker = new Speaker(out, clock());
		const speakingId = signal(0);
		const ra = new ReadAlong(speaker, { prefs: memoryPrefs(), key: (n) => `t.${n}`, speakingId, language: () => 'en-US' });
		ra.setVoice('de-DE', 'Flo (German (Germany))');
		let done = 0;
		const stop = ra.say('Ich lerne jeden Tag.', 'de', () => done++);
		await until(() => said.length === 1);
		expect([said[0]!.text, said[0]!.lang, said[0]!.voice?.name]).toEqual(['Ich lerne jeden Tag.', 'de-DE', 'Flo (German (Germany))']);
		expect(speaker.segments[0]?.item).toBeUndefined();
		expect(speakingId.peek()).toBe(0);
		end!();
		await until(() => done === 1);
		expect(speaker.state.status).toBe('idle');
		stop(); // over already: nothing more
		expect(done).toBe(1);
		// A second one, stopped when a reply is read aloud.
		ra.say('Noch einmal.', undefined, () => done++);
		await until(() => said.length === 2);
		ra.register(7, { painted: () => 'A reply.', segments: () => [{ text: 'A reply.', item: 7, index: 0 }] });
		ra.start(7, 'A reply.');
		expect(done).toBe(2);
		ra.stop();
		expect(await out.canSpeak!()).toBe(true);
		delete (globalThis as any).speechSynthesis;
		expect(await out.canSpeak!()).toBe(false);
	});

	test('voice and speed choices persist; the page language as a full tag', () => {
		const prefs = memoryPrefs();
		const speaker = new Speaker(fakeOut().out, clock());
		const ra = new ReadAlong(speaker, { prefs, key: (n) => `t.${n}`, speakingId: signal(0), language: () => 'zh-CN' });
		ra.setVoice('zh-CN', 'Tingting');
		ra.setRate(1.25);
		ra.setRate(3); // not offered: ignored
		const again = new ReadAlong(new Speaker(fakeOut().out, clock()), { prefs, key: (n) => `t.${n}`, speakingId: signal(0), language: () => 'zh-CN' });
		expect(again.voices.peek()).toEqual({ 'zh-CN': 'Tingting' });
		expect(again.rate.peek()).toBe(1.25);
		expect(again.speaker.rate).toBe(1.25);
		expect(again.speaker.voiceFor('zh-CN')).toBe('Tingting');
		expect([pageLanguage('zh', 'zh-TW'), pageLanguage('zh', 'en-US'), pageLanguage('en', 'en-GB'), pageLanguage('en', 'zh-CN'), pageLanguage(undefined, 'de-AT')]).toEqual(['zh-TW', 'zh-CN', 'en-GB', 'en-US', 'de-AT']);
	});
});

describe('what was heard (an interruption note, docs/voice-interruption.md §4.2)', () => {
	test('whole sentences before the current one, the current one up to the word being said', async () => {
		const f = fakeOut();
		const c = clock();
		const speaker = new Speaker(f.out, c);
		const ra = new ReadAlong(speaker, { prefs: memoryPrefs(), key: (k) => k, speakingId: signal(0), language: () => 'en-US' });
		const timed = [
			{ text: 'x', start: 0.1, end: 0.2 },
			{ text: 'y', start: 0.3, end: 0.5 },
			{ text: 'z', start: 0.6, end: 1.0 },
		];
		speaker.synth = async (text) => ({ mimeType: 'audio/wav', data: b64(text), words: text.split(' ').map((w, i) => ({ ...timed[i]!, text: w })) });
		speaker.say('I eat apples.');
		speaker.say('You eat pears.');
		expect(ra.heard()).toBe('');
		await until(() => f.playing);
		let t = 0;
		f.start(() => t, 1.2);
		t = 0.35;
		c.step(16);
		expect(ra.heard()).toBe('I eat');
		f.end();
		await until(() => f.playing);
		t = 0;
		f.start(() => t, 1.2);
		t = 0.15;
		c.step(16);
		expect(ra.heard()).toBe('I eat apples. You');
		ra.stop();
		expect(ra.heard()).toBe('');
	});
});
