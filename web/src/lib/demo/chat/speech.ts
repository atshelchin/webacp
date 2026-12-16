// A conversation's voice: what the computer's speech can do and getting it,
// hearing a voice message there, reading replies aloud (the computer's voice
// or the browser's), and the voice conversation that speaks each reply as it
// streams.

import { DeviceVoice, Sentences, type Recording } from '../voice/voice.ts';
import type { DeviceInfo, Item, Queued, SpeechInfo, SpeechInstall } from './types.ts';
import { ChatPart, message } from './util.ts';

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

	/** The computer's speech, when it has some: it then reads replies aloud and hears voice messages. */
	deviceVoice(): DeviceVoice | null {
		const chat = this.chat;
		if (!chat.conn || chat.status !== 'online' || !chat.info?.speech?.languages?.length) return null;
		return (this.#voice ??= new DeviceVoice(async (method, params) => {
			if (!chat.conn) throw new Error('The computer has disconnected');
			return chat.conn.request(method, params);
		}));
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
		if (this.#interrupted || chat.replay || (!chat.voiceMode && !this.#voiceTurn) || chat.hub.current !== chat) return;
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
		if (this.#heardLang) stream.item.lang = this.#heardLang;
		if (delta || stream.done) this.chat.speaker.stream('reply-' + id, delta, stream.done, this.#heardLang ? { lang: this.#heardLang } : {});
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
