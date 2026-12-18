import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Speech, spokenAnswer, refusalFirst } from '../../src/lib/demo/chat/speech.ts';
import { Files } from '../../src/lib/demo/chat/files.ts';
import { DeviceVoice, Mic, Speaker, Sentences, languageOf, matchWakeWord, speakable } from '../../src/lib/demo/voice/voice.ts';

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

function voiceReply() {
	const spoken = [];
	const speaker = { say: text => spoken.push(text), stop() { spoken.push('stop'); } };
	const items = [];
	const chat = { items, voiceMode: true, speaker, hub: {} };
	chat.hub.current = chat;
	return { speech: new Speech(chat), chat, items, spoken, speaker };
}

test('a tool splits the speech cursor, keeps the tail, and shares the turn budget', () => {
	const { speech, items, spoken } = voiceReply();
	items.push({ kind: 'agent', id: 1, text: 'One sentence. Pending words' });
	speech.speakStream();
	items.push({ kind: 'tool' }, { kind: 'agent', id: 2, text: 'Done!' });
	speech.speakStream();
	assert.deepEqual(spoken, ['One sentence.', 'Pending words', 'Done!']);
	items.at(-1).text += 'x'.repeat(320) + '!';
	speech.speakStream();
	items.push({ kind: 'tool' }, { kind: 'agent', id: 3, get text() { throw Error('past budget'); } });
	speech.speakStream();
	items.push({ kind: 'tool' });
	speech.speakStream(true);
	items.push({ kind: 'agent', id: 4, text: 'Next turn' });
	speech.speakStream(true);
	assert.deepEqual(spoken.slice(3), ['x'.repeat(320) + '!', 'Next turn']);
});

test('a final tool closes the device stream once, even if the last words have no punctuation', () => {
	const { speech, items, speaker } = voiceReply();
	const parts = [];
	speaker.device = {};
	speaker.stream = (id, text, end) => parts.push([id, text, end]);
	items.push({ kind: 'agent', id: 1, text: 'Pending words' });
	speech.speakStream();
	items.push({ kind: 'tool' });
	speech.speakStream(true);
	speech.speakStream(true);
	assert.deepEqual(parts, [['reply-1', 'Pending words', false], ['reply-1', '', true]]);
});

test('interrupting voice silences late tokens and the final callback until the next turn', () => {
	const { speech, items, spoken } = voiceReply();
	items.push({ kind: 'agent', id: 1, text: 'Hello! Pending' });
	speech.speakStream();
	speech.stopReply();
	items.at(-1).text += ' words!';
	speech.speakStream();
	speech.speakStream(true);
	speech.beginTurn([]);
	items.push({ kind: 'agent', id: 2, text: 'Back.' });
	speech.speakStream(true);
	assert.deepEqual(spoken, ['Hello!', 'stop', 'Back.']);
});

test('history playback and background voice turns cannot borrow the active speaker', () => {
	const { chat, speech, items, speaker, spoken } = voiceReply();
	items.push({ kind: 'agent', id: 1, text: 'An old reply!' });
	chat.replay = 'show';
	speech.speakStream();
	assert.deepEqual(spoken, []);
	chat.replay = null;
	chat.voiceMode = false;
	chat.hub.current = {};
	const active = speaker.device = {};
	speech.beginTurn([{ recording: {} }]);
	chat.hub.current = chat;
	speech.speakStream(true);
	assert.deepEqual(spoken, []);
	assert.equal(speaker.device, active);
	chat.voiceMode = true;
	speech.beginTurn([]);
	assert.equal(speaker.device, null);
});

test('a new voice turn never inherits the language of a previous recording', async () => {
	const { chat, speech, speaker, items } = voiceReply();
	chat.status = 'online';
	chat.info = { speech: { languages: ['fr'] } };
	chat.conn = { request: async () => ({ text: 'Bonjour', lang: 'fr' }) };
	const languages = [];
	speaker.device = speech.deviceVoice();
	speaker.stream = (_id, _text, _end, opts) => languages.push(opts.lang);
	speech.beginTurn([{ recording: {} }]);
	await speech.hear({ data: '' });
	items.push({ kind: 'agent', id: 1, text: 'Salut' });
	speech.speakStream(true);
	speech.beginTurn([]);
	items.push({ kind: 'agent', id: 2, text: 'Welcome' });
	speech.speakStream(true);
	assert.deepEqual(languages, ['fr', undefined]);
});

test('a long voice reply reads the gist once and the next reply gets its own budget', () => {
	// 7fdb79d: four sentences use 316 characters. The browser finishes the fifth before stopping.
	const lines = Array.from({ length: 10 }, (_, i) => `Part ${i} ${'x'.repeat(71)}.`);
	const item = { id: 1, kind: 'agent', text: '' };
	const { chat, speech, spoken } = voiceReply();
	chat.items.push(item);
	for (const line of lines) {
		item.text += line + ' ';
		speech.speakStream();
	}
	speech.speakStream(true);
	assert.deepEqual(spoken, lines.slice(0, 5));
	chat.items.push({ id: 2, kind: 'agent', text: 'A new reply.' });
	speech.speakStream(true);
	assert.equal(spoken.at(-1), 'A new reply.');

	// On the computer the stream ends at the last sentence within its 600-character limit.
	const parts = [];
	chat.speaker.device = {};
	chat.speaker.stream = (id, text, end) => parts.push([id, text, end]);
	chat.items.push({ id: 3, kind: 'agent', text: lines.slice(0, 4).join(' ') });
	speech.speakStream();
	chat.items.at(-1).text = lines.join(' ');
	speech.speakStream();
	speech.speakStream(true);
	assert.deepEqual(parts, [['reply-3', lines.slice(0, 4).join(' '), false], ['reply-3', ' ' + lines.slice(4, 7).join(' '), true]]);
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

test('matchWakeWord handles English greetings, Chinese prefixes, punctuation, and word boundaries', () => {
	assert.equal(matchWakeWord('Hey Nova, stop and explain this', 'Nova'), 'stop and explain this');
	assert.equal(matchWakeWord('小智，帮我看一下报错', '小智'), '帮我看一下报错');
	assert.equal(matchWakeWord('你好小智！换一种实现', '小智'), '换一种实现');
	assert.equal(matchWakeWord('Supernovas are bright tonight', 'nova'), null);
	assert.equal(matchWakeWord('小智', '小智'), '');
});

test('DeviceVoice tracks playingNow, ducks GainNode, and protects stopped call-* streams', async (t) => {
	const gainTargets = [];
	const stopped = [];
	const gainNode = {
		gain: {
			value: 1,
			setTargetAtTime(val) { gainTargets.push(val); }
		},
		connect() {}
	};
	install(t, 'AudioContext', class {
		currentTime = 0;
		destination = {};
		async resume() {}
		async close() {}
		createGain() { return gainNode; }
		createBuffer(_, size, rate) {
			return { duration: size / rate, getChannelData: () => new Float32Array(size) };
		}
		createBufferSource() {
			return {
				connect() {},
				start() {},
				stop() { stopped.push('src'); }
			};
		}
	});
	const voice = new DeviceVoice(async () => {});
	voice.inCall = true;
	voice.notify('_webacp/speech/audio', { stream: 'call-1', data: 'AAAA', rate: 16000, seq: 7 });
	assert.equal(voice.busy, true);
	assert.deepEqual(voice.playingNow(), { stream: 'call-1', seq: 7 });

	voice.duck(true);
	voice.duck(false);
	assert.deepEqual(gainTargets, [0.22, 1.0]);

	voice.stop();
	assert.equal(stopped.length, 1);
	assert.equal(voice.busy, false);
	// Late chunks from an interrupted call-1 stream must stay silent, while call-2 auto-opens.
	voice.notify('_webacp/speech/audio', { stream: 'call-1', data: 'AAAA', rate: 16000, seq: 8 });
	assert.equal(voice.busy, false);
	voice.notify('_webacp/speech/audio', { stream: 'call-2', data: 'AAAA', rate: 16000, seq: 0 });
	assert.equal(voice.busy, true);
	assert.deepEqual(voice.playingNow(), { stream: 'call-2', seq: 0 });
	voice.dispose();
});

test('Speech handles real-time _webacp/voice/* call lifecycle, ducking, wake, queue, and turn end', () => {
	const events = [];
	const items = [];
	const chat = {
		status: 'online',
		agentId: 'antigravity',
		inAppFolder: false,
		replay: null,
		voiceMode: true,
		phase: 'ready',
		busy: false,
		callActive: true,
		callHearing: false,
		callDucked: false,
		callQueuedText: '',
		callWokeText: '',
		callError: '',
		items,
		turns: { closeThought() { events.push('closeThought'); } },
		conversations: { remember(title) { events.push(['remember', title]); } },
		config: { hasPending: false },
		hub: { current: null },
		speaker: {
			device: null,
			stop() { events.push('speaker.stop'); }
		},
		notice(msg, tone) { events.push(['notice', msg, tone]); }
	};
	chat.hub.current = chat;
	const speech = new Speech(chat);

	speech.onVoiceEvent('_webacp/voice/hearing', { on: true });
	assert.equal(chat.callHearing, true);
	speech.onVoiceEvent('_webacp/voice/barge', { action: 'duck' });
	assert.equal(chat.callDucked, true);
	speech.onVoiceEvent('_webacp/voice/barge', { action: 'release' });
	assert.equal(chat.callDucked, false);
	speech.onVoiceEvent('_webacp/voice/woke', { text: '停一下' });
	assert.equal(chat.callWokeText, '停一下');
	speech.onVoiceEvent('_webacp/voice/barge', { action: 'interrupt' });
	assert.ok(events.includes('speaker.stop'));

	speech.onVoiceEvent('_webacp/voice/heard', { text: '排队中的消息', queued: true });
	assert.equal(chat.callQueuedText, '排队中的消息');
	assert.equal(items.length, 0);

	speech.onVoiceEvent('_webacp/voice/heard', { text: '帮我写个测试' });
	assert.equal(chat.callQueuedText, '');
	assert.equal(chat.callWokeText, '');
	assert.equal(chat.busy, true);
	assert.equal(items.length, 1);
	assert.equal(items[0].text, '帮我写个测试');

	speech.onVoiceEvent('_webacp/voice/turn_ended', {});
	assert.equal(chat.busy, false);
	speech.onVoiceEvent('_webacp/voice/error', { message: 'mic lost' });
	assert.equal(chat.callError, 'mic lost');
	speech.onVoiceEvent('_webacp/voice/ended', {});
	assert.equal(chat.callActive, false);
});

test('DeviceVoice.pause and Speech handle two-phase smartBarge pause and resume events', async (t) => {
	const lifecycle = [];
	install(t, 'AudioContext', class {
		currentTime = 0;
		async resume() { lifecycle.push('resume'); }
		async suspend() { lifecycle.push('suspend'); }
		async close() { lifecycle.push('close'); }
		createGain() { return { gain: { value: 1, setTargetAtTime() {} }, connect() {} }; }
		createBuffer(_, size, rate) { return { duration: size / rate, getChannelData: () => new Float32Array(size) }; }
		createBufferSource() { return { connect() {}, start() {}, stop() {} }; }
	});
	const voice = new DeviceVoice(async () => {});
	voice.inCall = true;
	voice.notify('_webacp/speech/audio', { stream: 'call-1', data: 'AAAA', rate: 16000, seq: 2 });
	assert.deepEqual(voice.playingNow(), { stream: 'call-1', seq: 2 });

	voice.pause(true);
	assert.equal(voice.playingNow(), undefined, 'paused playback reports not playing');
	voice.pause(false);
	assert.deepEqual(voice.playingNow(), { stream: 'call-1', seq: 2 });
	assert.ok(lifecycle.includes('suspend'));
	assert.ok(lifecycle.includes('resume'));
	voice.dispose();
});

test('upgraded matchWakeWord supports fuzzy typos, spaces, multi-greetings, primary words, and Chinese homophones', () => {
	assert.equal(matchWakeWord('Hey Anti gravity, check the build', 'Antigravity'), 'check the build');
	assert.equal(matchWakeWord('Antigravty run tests', 'Antigravity'), 'run tests');
	assert.equal(matchWakeWord('嘿，你好小智，查一下日志', '小智'), '查一下日志');
	assert.equal(matchWakeWord('晓志，打开终端', '小智'), '打开终端');
	assert.equal(matchWakeWord('Hey Claude, explain this diff', 'Claude Code'), 'explain this diff');
	assert.equal(matchWakeWord('Antigravityx hello', 'Antigravity'), null);
});

test('Files.openFile and attachWorkspaceFile route PDF/Office documents to unified previewDoc and preserve workspacePath', async () => {
	const items = [];
	const requests = [];
	const chat = {
		status: 'online',
		cwd: '/proj',
		relay: 'wss://relay.webacp.dev',
		info: { version: '0.11.0' },
		device: { id: 'dev-1' },
		items,
		previewDoc: null,
		conn: {
			async request(method, params) {
				requests.push([method, params]);
				if (method === '_webacp/file/read' && params.length === 0) {
					return { path: '/proj/docs/q4.xlsx', name: 'q4.xlsx', mime: 'application/octet-stream', size: 4096 };
				}
				if (method === '_webacp/file/read' && params.preview) {
					return { path: '/proj/docs/report.pdf', name: 'report.pdf', mime: '', size: 2048, base64: 'JVBERi0=' };
				}
				return {};
			}
		},
		notice() {}
	};
	const files = new Files(chat);
	files.openFile('docs/q4.xlsx');
	await new Promise((r) => setTimeout(r, 10));
	assert.equal(items.length, 0, 'Office doc opens in previewDoc instead of dead /f/ iframe item');
	assert.equal(chat.previewDoc?.workspacePath, '/proj/docs/q4.xlsx');
	assert.equal(chat.previewDoc?.mime, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');

	const att = await files.attachWorkspaceFile('docs/report.pdf');
	assert.equal(att.workspacePath, '/proj/docs/report.pdf');
	assert.equal(att.mime, 'application/pdf');
	assert.equal(att.base64, 'JVBERi0=');
});

test('a permission answered aloud: a short yes, always or no; anything longer is not an answer', () => {
	for (const t of ['可以。', '允许', '好的', '行吧', '没问题，继续', 'Yes.', 'okay', 'go ahead', 'Sure!']) assert.equal(spokenAnswer(t), 'yes', t);
	for (const t of ['总是允许', 'always allow', '以后都可以']) assert.equal(spokenAnswer(t), 'always', t);
	for (const t of ['不行', '不要。', '拒绝', '不对', '不好', '算了', 'No.', "don't", 'cancel']) assert.equal(spokenAnswer(t), 'no', t);
	for (const t of ['还有别的吗', '帮我看看这个文件夹里有哪些文件', 'what does this command do', '', '嗯']) assert.equal(spokenAnswer(t), null, t);
});

test('a permission answered aloud: only words that are all an answer, not a yes word inside other words', () => {
	// Heard in a real room: another voice nearby, the agent's own question coming back, a person going on.
	for (const t of ['意思是早上好。', '你好', '早上好', '银行', '对面那个', '好像不对劲', '不好意思', '可以吗？', '好的，今天我们练习德语', '可以，但是别删文件', 'Go to the folder', 'okay so what is next'])
		assert.equal(spokenAnswer(t), null, t);
	for (const t of ['嗯，好的', '好的好的', '可以的', '行，去吧', '那就运行吧', '对的', 'ok, do it', 'yes please', 'Sure, go ahead.']) assert.equal(spokenAnswer(t), 'yes', t);
	for (const t of ['不用了', '先别', '不要不要', 'No, don\'t.', '算了吧']) assert.equal(spokenAnswer(t), 'no', t);
});

test('a refusal said first and then something else: no to the question, the rest a message', () => {
	for (const t of ['算了，先不用了。现在几点了？', '不用了，现在几点了？', '不对，我是说另一个文件夹', 'No, look at the other folder.']) assert.equal(refusalFirst(t), true, t);
	for (const t of ['不用了', '不好意思，我想问一下', '可以，但是别删文件', '现在几点了？', '不要紧，继续说']) assert.equal(refusalFirst(t), false, t);
});

test('a permission answered aloud: never "always" by voice, never the agent\'s own echo', () => {
	const answers = [];
	const notices = [];
	const item = { kind: 'permission', id: 9, title: 'ls -la', options: [
		{ optionId: 'yes', kind: 'allow_once', name: 'Yes' },
		{ optionId: 'always', kind: 'allow_always', name: "Yes, and don't ask again for ls commands" },
		{ optionId: 'no', kind: 'reject_once', name: 'No' }
	] };
	const chat = {
		items: [{ kind: 'agent', id: 1, text: '我先看一下文件夹，可以吗？' }],
		waitingPermissions: [item], voiceMuted: false, info: { features: [] },
		answer: (i, id) => answers.push(id), notice: (t) => notices.push(t),
		conn: { request: async () => ({}) }, status: 'online'
	};
	chat.hub = { current: chat };
	const speech = new Speech(chat);
	speech.onVoiceEvent('_webacp/voice/heard', { text: '总是允许', queued: true });
	assert.deepEqual(answers, [], 'a lasting permission is not given by voice');
	assert.equal(notices.length, 1);
	// The words the agent just said, heard right after its voice: its echo.
	chat.info = { features: [], speech: { languages: ['zh'] } };
	let sounded = Date.now();
	Object.defineProperty(speech.deviceVoice(), 'soundedAt', { get: () => sounded });
	speech.onVoiceEvent('_webacp/voice/heard', { text: '可以。', queued: true });
	assert.deepEqual(answers, [], 'its own words are not an answer');
	// Later (its voice long quiet), the person: allowed once.
	sounded = Date.now() - 10_000;
	speech.onVoiceEvent('_webacp/voice/heard', { text: '可以。', queued: true });
	assert.deepEqual(answers, ['yes']);
});
