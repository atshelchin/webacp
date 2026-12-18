// A conversation's voice: what the computer's speech can do and getting it,
// hearing a voice message there, reading replies aloud (the computer's voice
// or the browser's), and the voice conversation that speaks each reply as it
// streams.

import { cueSounding, DeviceVoice, playEarcon, Sentences, voicePrefs, type BargeInMode, type Recording } from '../voice/voice.ts';
import type { DeviceInfo, Item, Queued, SpeechInfo, SpeechInstall } from './types.ts';
import { ChatPart, message, nextId } from './util.ts';
import { get } from 'svelte/store';
import { lang, ui } from '../../i18n.ts';

type Reply = Extract<Item, { kind: 'agent' }>;
type Reading = { item: Reply; sent: number; done: boolean };

export class Speech extends ChatPart {
	#sentences = new Sentences();
	/** Characters already spoken in this reply (a voice conversation reads the
	 * gist, about half a minute; the rest is in the chat). */
	#spokenChars = 0;
	/** This turn answers a voice message: its reply is read aloud as it streams. */
	#voiceTurn = false;
	/** The language of the last voice message, as the computer heard it ('' when it did not say). */
	#heardLang = '';
	/** The computer's voice for this conversation's connection (when it has speech). */
	#voice: DeviceVoice | null = null;
	#streamed: Reading | undefined;
	#interrupted = false;

	/** Speech on the computer (webacp DESIGN.md §18): 'ready' (it reads replies aloud and hears voice messages),
	 * 'installing', 'missing' (webacp 0.10 or later without it yet: it can get it) or 'none' (an older webacp). Nothing
	 * is ever downloaded into the browser: without the computer's speech, replies are read with the browser's own
	 * voice and voice messages go to the agent as recordings. */
	get computerSpeech(): 'ready' | 'installing' | 'missing' | 'none' {
		const speech = this.chat.info?.speech;
		if (speech?.engine !== 'webacp-speech') return 'none';
		if (speech.languages?.length) return 'ready';
		return Object.keys(this.chat.speechInstalls).length ? 'installing' : 'missing';
	}

	/** Whether the connected computer supports real-time Silero-VAD voice calls (`_webacp/voice/call`). */
	get hasDeviceCall(): boolean {
		const chat = this.chat;
		// Reactive state first: `conn` is a plain field, and a check that stops at it is never looked at again.
		return chat.status === 'online' && !!chat.info?.speech?.call && !!chat.info?.speech?.languages?.length && !!chat.conn;
	}

	/** Whether the computer can dictate (a call that only gives words back): `voice-dictate` in its features.
	 * Older computers would take a dictation for a call and send the words to the agent. */
	get hasDictation(): boolean {
		return !!this.chat.info?.features?.includes('voice-dictate') && this.hasDeviceCall;
	}

	/** The computer's speech, when it has some: it then reads replies aloud and hears voice messages. */
	deviceVoice(): DeviceVoice | null {
		const chat = this.chat;
		if (!chat.conn || chat.status !== 'online' || !chat.info?.speech?.languages?.length) return null;
		if (!this.#voice) {
			const voice = new DeviceVoice(async (method, params) => {
				if (!chat.conn) throw new Error('The computer has disconnected');
				return chat.conn.request(method, params);
			});
			voice.onchange = (busy) => {
				if (chat.hub.current === chat && chat.speaker) {
					chat.speaking = busy;
				}
			};
			this.#voice = voice;
		}
		return this.#voice;
	}

	/** Start or join a real-time streaming voice call on this computer (`_webacp/voice/call`). */
	async startDeviceCall(opts: { pause: number; bargeIn: BargeInMode; wakeWord: string }) {
		const chat = this.chat;
		if (!chat.conn || chat.status !== 'online') throw new Error('The computer is offline');
		await chat.lifecycle.exclusive(async () => {
			if (chat.phase === 'idle' && chat.restored) {
				const restored = chat.restored;
				chat.restored = null;
				const reopened = restored.record && (restored.agent !== chat.agentId || restored.bare) ? false : await chat.lifecycle.reopen(restored);
				if (!reopened && restored.record) {
					chat.continues = restored.sessionId;
					chat.bare = !!restored.bare;
				}
			}
			if (chat.phase === 'idle') await chat.lifecycle.startSession();
		});
		const device = this.deviceVoice();
		if (!device || !chat.sessionId) throw new Error('Voice call unavailable');
		device.inCall = true;
		chat.speaker.device = device;
		chat.speaker.unlock();
		await chat.conn.request('_webacp/voice/call', {
			sessionId: chat.sessionId,
			pause: opts.pause,
			voices: voicePrefs(),
			bargeIn: opts.bargeIn,
			smartBarge: true,
			...(opts.wakeWord.trim() ? { wakeWord: opts.wakeWord.trim() } : {})
		});
		chat.callActive = true;
		chat.callHearing = false;
		chat.callDucked = false;
		chat.callQueuedText = '';
		chat.callWokeText = '';
		chat.callError = '';
		playEarcon('open');
	}

	/** Dictation into the message box: the computer hears the microphone like a call's and gives the words
	 * back as text (`heard` with `dictated`), to `ondictated`; nothing goes to the agent. */
	ondictated: ((text: string) => void) | null = null;

	async startDictation() {
		const chat = this.chat;
		if (!chat.conn || chat.status !== 'online') throw new Error('The computer is offline');
		await chat.lifecycle.exclusive(async () => {
			if (chat.phase === 'idle') await chat.lifecycle.startSession();
		});
		if (!chat.sessionId) throw new Error('Dictation unavailable');
		await chat.conn.request('_webacp/voice/call', { sessionId: chat.sessionId, pause: 0.9, bargeIn: 'tap', dictate: true });
		chat.callActive = true;
		chat.dictating = true;
		chat.callHearing = false;
		chat.callPartial = '';
		chat.callError = '';
	}

	/** Stop dictating: what is being said still comes (a tap ends it), then the computer stops listening. */
	async endDictation(keep = true) {
		const chat = this.chat;
		if (!chat.dictating) return;
		if (keep && chat.conn && chat.callHearing) {
			await chat.conn.request('_webacp/voice/tap', {}).catch(() => {});
			for (let i = 0; i < 30 && chat.callHearing; i++) await new Promise((r) => setTimeout(r, 50));
		}
		chat.dictating = false;
		chat.callActive = false;
		chat.callHearing = false;
		chat.callPartial = '';
		await chat.conn?.request('_webacp/voice/hangup', {}).catch(() => {});
	}

	/** Hot-update streaming call settings (pause patience, bargeIn mode, wakeWord, voices). */
	async updateDeviceCall(opts: { pause: number; bargeIn: BargeInMode; wakeWord: string }) {
		const chat = this.chat;
		if (!chat.callActive || !chat.conn || !chat.sessionId) return;
		await chat.conn
			.request('_webacp/voice/call', {
				sessionId: chat.sessionId,
				pause: opts.pause,
				voices: voicePrefs(),
				bargeIn: opts.bargeIn,
				...(opts.wakeWord.trim() ? { wakeWord: opts.wakeWord.trim() } : {})
			})
			.catch(() => {});
	}

	sendCallAudio(data: string) {
		const chat = this.chat;
		if (!chat.callActive || !chat.conn) return;
		const playing = this.#voice?.playingNow();
		// Our own cue in the room (the computer would hear it as someone talking, even cut in): silence instead.
		if (cueSounding()) data = silentLike(data);
		chat.conn.notify('_webacp/voice/hear', { data, ...(playing ? { playing } : {}) });
	}

	tapDeviceCall() {
		const chat = this.chat;
		if (!chat.callActive || !chat.conn) return Promise.resolve();
		return chat.conn.request('_webacp/voice/tap', {}).catch(() => {});
	}

	muteDeviceCall(on: boolean) {
		const chat = this.chat;
		if (!chat.callActive || !chat.conn) return Promise.resolve();
		return chat.conn.request('_webacp/voice/mute', { on }).catch(() => {});
	}

	async endDeviceCall() {
		const chat = this.chat;
		const wasActive = chat.callActive;
		chat.callActive = false;
		chat.callHearing = false;
		chat.callDucked = false;
		chat.voiceMuted = false;
		chat.callQueuedText = '';
		chat.callWokeText = '';
		chat.callError = '';
		if (this.#voice) {
			this.#voice.inCall = false;
			this.#voice.stop();
		}
		if (wasActive && chat.conn) {
			await chat.conn.request('_webacp/voice/hangup', {}).catch(() => {});
			playEarcon('end');
		}
	}

	/** The sentence of the computer's voice being heard now ('' when none is known). */
	saying(): string {
		return this.#voice?.saying() ?? '';
	}

	/** How loud the computer's voice plays now, 0–1. */
	outputLevel(): number {
		return this.#voice?.level() ?? 0;
	}

	/** Handle `_webacp/voice/*` notifications during a streaming call or voice message. */
	onVoiceEvent(method: string, params: any) {
		const chat = this.chat;
		if (method === '_webacp/voice/hearing') {
			chat.callHearing = !!params?.on;
			if (chat.callHearing) chat.callError = '';
			else chat.callPartial = '';
		} else if (method === '_webacp/voice/partial') {
			if (chat.callHearing) chat.callPartial = String(params?.text ?? '');
		} else if (method === '_webacp/voice/barge') {
			const action = params?.action;
			if (action === 'duck') {
				chat.callDucked = true;
				this.#voice?.duck(true);
			} else if (action === 'release') {
				chat.callDucked = false;
				this.#voice?.duck(false);
			} else if (action === 'pause') {
				chat.callDucked = false;
				this.#voice?.pause(true);
			} else if (action === 'resume') {
				chat.callDucked = false;
				this.#voice?.pause(false);
			} else if (action === 'interrupt') {
				chat.callDucked = false;
				this.#voice?.stop();
				chat.speaker?.stop();
			}
		} else if (method === '_webacp/voice/woke') {
			chat.callWokeText = String(params?.remainder || params?.text || '');
			playEarcon('wake');
		} else if (method === '_webacp/voice/heard' && params?.dictated) {
			chat.callHearing = false;
			chat.callPartial = '';
			const text = String(params?.text ?? '').trim();
			if (text && chat.dictating) this.ondictated?.(text);
		} else if (method === '_webacp/voice/heard') {
			const text = String(params?.text ?? '');
			if (this.#answeredAloud(text)) return;
			if (params?.queued) {
				chat.callQueuedText = text;
				return;
			}
			chat.callQueuedText = '';
			chat.callHearing = false;
			chat.callPartial = '';
			chat.callWokeText = '';
			playEarcon('send');
			chat.turns?.closeThought();
			if (text) chat.items.push({ kind: 'user', id: nextId(), text });
			chat.busy = true;
			chat.usedAt = Date.now();
			chat.conversations?.remember(text || 'Voice message');
		} else if (method === '_webacp/voice/turn_ended') {
			chat.turns?.closeThought();
			chat.busy = false;
			if (params?.error) chat.notice(String(params.error), 'error');
			if (chat.inAppFolder) chat.loadLoop();
			if (chat.config?.hasPending && chat.phase === 'ready') void chat.config.applyPendingOptions();
		} else if (method === '_webacp/voice/error') {
			chat.callError = String(params?.message ?? '');
		} else if (method === '_webacp/voice/ended') {
			chat.callActive = false;
			chat.callHearing = false;
			chat.callDucked = false;
			chat.callQueuedText = '';
			chat.callWokeText = '';
			if (this.#voice) this.#voice.inCall = false;
		} else if (method === '_webacp/voice/transcript') {
			const text = String(params?.text ?? '').trim();
			if (!text) return;
			const last = chat.items.findLast((i) => i.kind === 'user' && !!i.audio && !i.text);
			if (last?.kind === 'user') last.text = text;
		}
	}

	/** Words heard while the agent waits for a permission: a short yes or no answers it (the card's own
	 * options), and the words are not sent on to the agent (`_webacp/voice/unqueue`). */
	#answeredAloud(text: string): boolean {
		const chat = this.chat;
		const item = chat.waitingPermissions?.[0];
		if (!item || chat.voiceMuted || item.kind !== 'permission') return false;
		const said = spokenAnswer(text);
		// "不用了，现在几点了？": no to the question, and the rest goes on as a message (so false: not taken).
		const refusing = !said && refusalFirst(text);
		if (!said && !refusing) return false;
		const t = ui(get(lang)).voiceBar;
		const drop = () => {
			chat.callQueuedText = '';
			chat.callHearing = false;
			chat.callPartial = '';
			if (chat.info?.features?.includes('voice-unqueue')) chat.conn?.request('_webacp/voice/unqueue', {}).catch(() => {});
		};
		// A lasting permission is given by hand, never by what a microphone heard.
		if (said === 'always') {
			drop();
			chat.notice(t.permAlwaysTap, 'info');
			return true;
		}
		// The agent's own voice, just now, saying these words ("…可以吗？"): its echo, not the person.
		// (When its voice was last heard: kept by the player, whoever listens to its changes.)
		if (this.#voice && Date.now() - this.#voice.soundedAt < 3000) {
			const last = chat.items.findLast((i) => i.kind === 'agent');
			const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
			if (last?.kind === 'agent' && flat(last.text).includes(flat(text))) {
				drop();
				chat.notice(t.permTapPlease, 'info');
				return true;
			}
		}
		const options = item.options;
		if (refusing) {
			const reject = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind?.startsWith('reject'));
			if (reject) chat.answer(item, reject.optionId);
			return false;
		}
		const option =
			said === 'yes'
					? (options.find((o) => o.kind === 'allow_once') ?? options.find((o) => o.kind?.startsWith('allow')))
					: (options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind?.startsWith('reject')));
		if (!option) return false;
		chat.answer(item, option.optionId);
		drop();
		playEarcon('send');
		return true;
	}

	/** A `_webacp/speech/…` notification, for the computer's voice. */
	notify(method: string, params: any) {
		this.#voice?.notify(method, params);
	}

	/** What speech the computer has and can get (`_webacp/speech/info`). */
	speechInfo(): Promise<SpeechInfo> {
		return this.chat.conn!.request<SpeechInfo>('_webacp/speech/info');
	}

	/** About to hear a voice message: have the computer load its speech now (hearing it, then saying the reply), not
	 * when it arrives. */
	warmSpeech() {
		if (this.deviceVoice()) this.chat.conn?.request('_webacp/speech/warm', {}).catch(() => {});
	}

	/** Say a sample in `lang` with `voice` (from a tap in the voice settings). */
	previewVoice(lang: string, voice: string, text: string) {
		const device = this.deviceVoice();
		if (!device) return;
		const speaker = this.chat.speaker;
		speaker.stop();
		speaker.device = device;
		speaker.unlock();
		device.onchange = () => {};
		device.say(`preview-${Date.now()}`, text, true, { lang, voice }).catch((e) => this.chat.notice(`Could not play the voice: ${message(e)}`, 'error'));
	}

	/** Have the computer get speech for `langs`, or its own languages (in the background; several at once; progress in
	 * `speechInstalls`). */
	async installSpeech(langs: string[] = []) {
		const chat = this.chat;
		if (!chat.conn || this.computerSpeech === 'none') return;
		const keys = langs.length ? langs.filter((l) => !chat.speechInstalls[l]) : ['*'];
		if (!keys.length || (keys[0] === '*' && Object.keys(chat.speechInstalls).length)) return;
		chat.speechInstalls = { ...chat.speechInstalls, ...Object.fromEntries(keys.map((l) => [l, { done: 0, total: 0, lang: l }])) };
		this.watchSpeech();
		const conn = chat.conn;
		try {
			await conn.request('_webacp/speech/install', { langs });
			chat.info = await conn.request<DeviceInfo>('_webacp/info');
			chat.notice(`Speech is ready on ${chat.info?.name ?? 'your computer'}: it now reads replies aloud and hears voice messages.`, 'info');
		} catch (error) {
			chat.notice(`Could not get speech on ${chat.info?.name ?? 'your computer'}: ${message(error)}`, 'error');
		} finally {
			const rest = { ...chat.speechInstalls };
			for (const l of keys) delete rest[l];
			chat.speechInstalls = rest;
		}
	}

	/** Progress of the computer's installs (`{lang: "en,zh", done, total}` each), by language. */
	installsFrom(list: SpeechInstall[]) {
		const out: Record<string, SpeechInstall> = {};
		for (const i of list) for (const l of i.lang.split(',').filter(Boolean)) out[l] = i;
		return out;
	}

	#speechWatch = 0;
	#disposed = false;

	dispose() {
		this.#disposed = true;
		clearTimeout(this.#speechWatch);
		if (this.chat.callActive) void this.endDeviceCall();
		if (this.#voice) {
			if (this.chat.speaker.device === this.#voice) this.chat.speaker.device = null;
			this.#voice.dispose();
			this.#voice = null;
		}
	}

	/** While the computer is getting speech (asked by this page, another, or by itself after an update): its progress
	 * every two seconds (from `_webacp/speech/info`), and the device info again as each language is ready. */
	watchSpeech() {
		const chat = this.chat;
		const speech = chat.info?.speech;
		if (this.#disposed || this.#speechWatch || speech?.engine !== 'webacp-speech' || (speech.languages?.length && !Object.keys(chat.speechInstalls).length)) return;
		const tick = async () => {
			const conn = chat.conn;
			if (!conn || chat.status !== 'online') return void (this.#speechWatch = 0);
			try {
				const now = await conn.request<SpeechInfo & { installing: SpeechInstall[] }>('_webacp/speech/info');
				if (this.#disposed || chat.conn !== conn) return void (this.#speechWatch = 0);
				// What the computer is installing, and what this page asked for that it has not started counting yet.
				const busy = now.installing ?? [];
				const asked = Object.fromEntries(Object.entries(chat.speechInstalls).filter(([, i]) => i.total === 0));
				chat.speechInstalls = { ...asked, ...this.installsFrom(busy) };
				if (now.installed.length !== (chat.info?.speech?.languages?.length ?? 0)) chat.info = await conn.request<DeviceInfo>('_webacp/info');
				if (!busy.length && !Object.keys(asked).length && now.installed.length) return void (this.#speechWatch = 0);
			} catch {
				// offline for a moment: try again
			}
			if (!this.#disposed) this.#speechWatch = window.setTimeout(tick, 2000);
		};
		this.#speechWatch = window.setTimeout(tick, 0);
	}

	/** The words of a voice message, heard on the computer; null when it has no speech (yet): then the agent gets the
	 * recording as a file on the computer. A computer that can get speech starts getting it. */
	async hear(recording: Recording): Promise<string | null> {
		const chat = this.chat;
		if (!this.deviceVoice()) {
			if (this.computerSpeech === 'missing') {
				this.installSpeech();
				chat.notice(`Getting speech for ${chat.info?.name ?? 'your computer'} (once, on the computer). Until then the agent gets voice messages as recordings.`, 'info');
			}
			return null;
		}
		try {
			const heard = await chat.conn!.request<{ text: string; lang: string | null }>('_webacp/speech/transcribe', { data: recording.data });
			// The reply is read in the language the person spoke.
			this.#heardLang = heard.lang ?? '';
			return heard.text;
		} catch {
			return null;
		}
	}

	/** Read one reply aloud (again: stop). Call from a tap. */
	readAloud(item: Reply) {
		const chat = this.chat;
		const speaker = chat.speaker;
		const same = chat.speakingId === item.id;
		this.stopReply();
		if (same) return;
		speaker.device = this.deviceVoice();
		speaker.unlock();
		chat.speakingId = item.id;
		if (speaker.device) {
			// In the language it was read in by itself, so it sounds the same.
			speaker.stream(`read-${item.id}-${Date.now()}`, item.text, true, item.lang ? { lang: item.lang } : {});
			return;
		}
		const sentences = new Sentences();
		for (const sentence of sentences.take(item.text, true)) speaker.say(sentence);
	}

	/** Start or end a voice conversation (from a tap). */
	setVoiceMode(on: boolean) {
		const chat = this.chat;
		const speaker = chat.speaker;
		chat.voiceMode = on;
		this.stopReply();
		this.#interrupted = !on;
		if (!on && chat.callActive) void this.endDeviceCall();
		if (on) {
			speaker.device = this.deviceVoice();
			speaker.unlock();
			// Get the speech models ready now, not on the first turn; a computer without speech yet starts getting it
			// (meanwhile the browser's own voice reads).
			if (speaker.device) chat.conn?.request('_webacp/speech/warm', {}).catch(() => {});
			else if (this.computerSpeech === 'missing') this.installSpeech();
		}
	}

	/** A turn begins with `messages`. */
	beginTurn(messages: Queued[]) {
		const chat = this.chat;
		this.#reset();
		this.#interrupted = chat.hub.current !== chat;
		this.#heardLang = '';
		if (this.#interrupted) return;
		this.#voiceTurn = messages.some(m => m.recording);
		if (!this.#voiceTurn && !chat.voiceMode) return;
		if (!chat.voiceMode) chat.speaker.stop();
		chat.speaker.device = this.deviceVoice();
		if (!chat.voiceMode) chat.speaker.unlock();
	}

	/** A tap or barge-in stops this reply, including chunks still in flight. */
	stopReply() {
		this.#interrupted = true;
		this.#reset();
		if (this.chat.hub.current === this.chat) this.chat.speaker.stop();
	}

	#reset() {
		this.#streamed = undefined;
		this.#sentences.reset();
		this.#spokenChars = 0;
		this.#voiceTurn = false;
	}

	/** Read a turn's gist. A tool boundary ends a message, not the turn. */
	speakStream(final = false) {
		const chat = this.chat;
		if (chat.callActive || this.#interrupted || chat.replay || (!chat.voiceMode && !this.#voiceTurn) || chat.hub.current !== chat) return;
		const last = chat.items.at(-1);
		const item = last?.kind === 'agent' ? last : undefined;
		const prior = this.#streamed;
		if (prior && prior.item.id !== item?.id) {
			if (!prior.done) {
				if (chat.speaker.device) chat.speaker.stream('reply-' + prior.item.id, '', true);
				else this.#say(prior.item, true);
			}
			this.#sentences.reset();
			this.#streamed = undefined;
		}
		if (item) {
			if (!this.#streamed && !chat.voiceMode) chat.speakingId = item.id;
			const stream = this.#streamed ??= { item, sent: 0, done: false };
			if (chat.speaker.device) this.#send(stream, final);
			else this.#say(item, final);
		}
		if (final) this.#reset();
	}

	/** The device cuts its own sentences. Finish at a boundary within 600 characters. */
	#send(stream: Reading, final: boolean) {
		if (stream.done) return;
		const { text, id } = stream.item;
		let end = text.length;
		if (end > 600) {
			const head = text.slice(0, 600);
			const stop = Math.max(...[...'。！？.!?\n'].map(c => head.lastIndexOf(c)));
			end = stop > stream.sent ? stop + 1 : 600;
		}
		const delta = text.slice(stream.sent, end);
		stream.sent = end;
		stream.done = final || text.length > 600;
		const replyLang = inferScriptLang(text, this.#heardLang);
		if (replyLang) stream.item.lang = replyLang;
		if (delta || stream.done) this.chat.speaker.stream('reply-' + id, delta, stream.done, replyLang ? { lang: replyLang } : {});
	}

	#say(item: Reply, final: boolean) {
		if (this.#spokenChars >= 320) return;
		for (const sentence of this.#sentences.take(item.text, final)) {
			this.chat.speaker.say(sentence);
			this.#spokenChars += sentence.length;
			if (this.#spokenChars >= 320) break;
		}
	}
}

function inferScriptLang(text: string, hint: string): string {
	if (!hint) return '';
	let cjk = 0;
	let latin = 0;
	for (const ch of text) {
		if (ch >= '\u4e00' && ch <= '\u9fff') cjk++;
		else if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) latin++;
	}
	if (cjk >= 2 || (cjk > 0 && latin === 0)) {
		return /^(zh|yue|ja|ko)/i.test(hint) ? hint : 'zh';
	}
	if (latin >= 3) {
		return !/^(zh|yue|ja|ko)/i.test(hint) ? hint : 'en';
	}
	return hint;
}

/** What may make up a spoken answer: the answers, and the small words around them. Each is a run of units (a
 * CJK character, or a Latin word). */
const ANSWER_WORDS: Record<'always' | 'no' | 'yes' | 'filler', string[]> = {
	always: ['总是允许', '一直允许', '都允许', '以后都可以', '以后都允许', '永远允许', 'always allow', 'always'],
	no: ['不行', '不要', '不可以', '不允许', '拒绝', '不对', '不好', '先别', '别做', '别运行', '别', '不用', '算了', '取消', '停', '不', 'no', 'nope', 'deny', 'dont', 'do not', 'reject', 'cancel', 'stop'],
	yes: ['可以', '允许', '同意', '好的', '好', '行', '确定', '没问题', '继续', '去吧', '是的', '是', '对', '对的', '当然', '运行', '执行', '批准', '没事', 'yes', 'yeah', 'yep', 'yup', 'allow', 'ok', 'okay', 'sure', 'go ahead', 'do it', 'approve', 'fine', 'go'],
	filler: ['嗯', '唔', '啊', '呀', '吧', '的', '了', '哦', '噢', '喔', '呢', '那', '就', '请', '嘛', '啦', '呗', '吗', '我', '先', '去', '这个', '一下', 'um', 'uh', 'oh', 'well', 'please', 'just', 'then', 'it', 'and']
};
const unitsOf = (text: string): string[] => text.toLowerCase().replace(/['’]/g, '').match(/[a-z0-9]+|[^\s\p{P}\p{S}a-z0-9]/gu) ?? [];
const PHRASES = (Object.entries(ANSWER_WORDS) as [keyof typeof ANSWER_WORDS, string[]][])
	.flatMap(([kind, words]) => words.map((w) => ({ kind, units: unitsOf(w) })))
	.sort((a, b) => b.units.length - a.units.length);

/** The answer `text` is made of, every unit of it an answer or a small word around one; else null. */
function answerOf(text: string): 'yes' | 'always' | 'no' | null {
	const units = unitsOf(text);
	if (!units.length || units.length > 12) return null;
	const kinds = new Set<string>();
	for (let at = 0; at < units.length; ) {
		const hit = PHRASES.find((p) => p.units.every((u, i) => units[at + i] === u));
		if (!hit) return null;
		kinds.add(hit.kind);
		at += hit.units.length;
	}
	// "…吗" asks, it does not answer ("可以吗？" is the agent's own question coming back).
	if (units.includes('吗')) return null;
	return kinds.has('always') ? 'always' : kinds.has('no') ? 'no' : kinds.has('yes') ? 'yes' : null;
}

/** A spoken yes / always / no (Chinese or English), or nothing: words that are not all an answer are not one
 * ("意思是早上好" has 好 in it, and is not a yes). */
export function spokenAnswer(text: string): 'yes' | 'always' | 'no' | null {
	return answerOf(text);
}

/** A refusal said first, then something else ("不用了，现在几点了？"): the refusal answers the question, and the
 * rest is a message. Only a no: a yes with more to it ("可以，但别删文件") waits for a clear answer. */
export function refusalFirst(text: string): boolean {
	const at = text.search(/[，,。.！!？?；;]/);
	if (at <= 0) return false;
	const rest = text.slice(at).replace(/^[\s\p{P}]+/u, '');
	return !!rest && answerOf(text.slice(0, at)) === 'no' && answerOf(text) === null;
}

/** Base64 PCM of silence as long as `data` (cached by length: the pieces are all about the same). */
const silences = new Map<number, string>();
function silentLike(data: string): string {
	const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
	const bytes = (data.length / 4) * 3 - pad;
	let quiet = silences.get(bytes);
	if (!quiet) {
		quiet = btoa(String.fromCharCode(...new Uint8Array(bytes)));
		if (silences.size > 8) silences.clear();
		silences.set(bytes, quiet);
	}
	return quiet;
}
