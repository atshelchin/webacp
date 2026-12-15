// The composer's voice rows: the recording row of a voice message (discard, waveform or the
// no-sound hint, time, send) and the voice-conversation bar. A chunk of its own, loaded with
// the voice code: ./composer.ts shows them while a recording or a voice conversation runs.
import { MIN_SECONDS } from '../chat/voice-base.ts';
import type { Conversation, Hub, VoiceMessageState } from '../chat/types.ts';
import { type Strings, t } from '../i18n/i18n.ts';
import { setHidden } from './composer.ts';
import { type IconName, clock, dots, h, icon, iconButton, text } from './dom.ts';
import '../i18n/i18n-more.ts';

/** The waveform's bars (the engine keeps the last 48 levels). */
const BARS = 48;
/** A recording this long with nothing but digital silence: say so. */
const SILENT_SECONDS = 3;

/** What the rows use of the composer. */
export interface VoiceRowsCtx {
	s: Strings;
	hub: Hub;
	recordingRow: HTMLElement;
	voiceRow: HTMLElement;
	input: HTMLTextAreaElement;
	setDraft(text: string): void;
	hangUp(): void;
}

export interface RecordingRow {
	update(rec: VoiceMessageState): void;
}

/** The recording row: discard, waveform (or the no-sound hint), time, send. */
export function recordingRowFor(o: VoiceRowsCtx, cv: Conversation, discard: HTMLButtonElement): RecordingRow {
	const { s, recordingRow, input, setDraft } = o;
	const bars = Array.from({ length: BARS }, () => h('i'));
	const heights: number[] = bars.map(() => -1);
	for (const b of bars) b.hidden = true;
	const wave = h('div', 'c-wave', ...bars);
	wave.setAttribute('aria-hidden', 'true');
	const hint = h('span', 'c-rec-hint', s.noMicSound);
	hint.hidden = true;
	const time = text('');
	const label = h('span', 'c-rec-time', h('b', 'c-rec-dot'), time);
	label.setAttribute('role', 'timer');
	discard.setAttribute('aria-label', discard.title = s.discardRecording);
	const done = iconButton('arrow-up', s.sendRecording, () => {
		const words = input.value;
		setDraft('');
		void cv.voice.finish(words);
	}, 'c-send c-rec-send');
	recordingRow.append(wave, hint, label, done);
	return {
		update(rec) {
			const levels = rec.levels.slice(-BARS);
			// Newest on the right: the last `levels.length` bars show, the rest wait hidden.
			const first = BARS - levels.length;
			for (let i = 0; i < BARS; i++) {
				const bar = bars[i]!;
				const height = i < first ? -1 : Math.max(3, Math.round(levels[i - first]! * 28));
				if (height === heights[i]) continue;
				heights[i] = height;
				setHidden(bar, height < 0);
				if (height >= 0) bar.style.height = `${height}px`;
			}
			const silent = !rec.preparing && rec.seconds >= SILENT_SECONDS && levels.length > 0 && levels.every((l) => l === 0);
			setHidden(hint, !silent);
			setHidden(wave, silent);
			const words = rec.preparing ? s.preparingRecording : clock(rec.seconds);
			if (time.data !== words) time.data = words;
			const disabled = rec.preparing || rec.seconds < MIN_SECONDS;
			if (rec.preparing && document.activeElement === done) discard.focus({ preventScroll: true });
			if (done.disabled !== disabled) done.disabled = disabled;
			recordingRow.toggleAttribute('data-preparing', rec.preparing);
		},
	};
}

export interface VoiceBar {
	update(): void;
	dispose(): void;
}

/** A short history of real input levels. Only the transforms change, even
 * while a pointer is held down. Don't carry samples across a pause. */
function inputMeter() {
	const bars = Array.from({ length: 23 }, () => h('i'));
	const el = h('span', 'c-vb-meter', ...bars);
	el.setAttribute('aria-hidden', 'true');
	const levels = Array<number>(bars.length).fill(0);
	return {
		el,
		update(level: number | null) {
			setHidden(el, level === null);
			if (level === null) return levels.fill(0);
			levels.pop();
			levels.unshift(Math.round(Math.sqrt(level) * 20));
			bars.forEach((bar, i) => {
				const transform = `scaleY(${Math.max(0.12, levels[i]! / 20)})`;
				if (bar.style.transform !== transform) bar.style.transform = transform;
			});
		},
	};
}

/** A late reply can turn Send into Interrupt during one touch or Space press.
 * M can also change Mute to Unmute before a press is released. */
function callButton(name: IconName, label: string, run: () => void, cls: string, size?: number) {
	let pointer: string | undefined;
	let space: string | undefined;
	const button = iconButton(name, label, (e) => {
		if (!e.detail || pointer === undefined || pointer === button.title) run();
	}, cls, size);
	button.addEventListener('pointerdown', () => { pointer = button.title; });
	button.addEventListener('keydown', (e) => {
		if (e.key === ' ' && !e.repeat) space = button.title;
	});
	button.addEventListener('keyup', (e) => {
		if (e.key === ' ' && space !== button.title) e.preventDefault();
	});
	return button;
}

/** The primary action follows the conversation. Keep its node stable
 * throughout a call, including microphone failures and retries. */
export function voiceBarFor(o: VoiceRowsCtx, cv: Conversation): VoiceBar {
	const { s, hub, voiceRow } = o;
	const mic = callButton('audio-lines', s.voiceSendNow, () => {
		if (cv.voice.conversation.peek()?.phase !== 'muted') return cv.voice.tap();
		// Returning to text also leaves the call's permission policy.
		void cv.voice.converse(false);
		o.input.focus();
	}, 'c-vb-mic', 21);
	const meter = inputMeter();
	const wait = dots();
	const paused = h('span', 'c-vb-paused', icon('mic-off', { size: 26 }));
	paused.setAttribute('aria-hidden', 'true');
	const words = h('span', 'c-vb-status');
	const hint = h('span', 'c-vb-hint');
	const copy = h('div', 'c-vb-copy', words, hint);
	copy.setAttribute('role', 'status');
	copy.setAttribute('aria-atomic', 'true');
	const mute = callButton('mic', s.voiceMute, () => cv.voice.toggleMute(), 'c-round c-voice-mute');
	const stop = iconButton('square', s.voiceStopAgent, () => {
		hub.stopSpeaking();
		cv.cancel();
	}, 'c-round c-vb-stop', 14);
	const end = iconButton('phone', s.voiceEnd, o.hangUp, 'c-round c-voice-end');
	mute.setAttribute('aria-keyshortcuts', 'M');
	end.setAttribute('aria-keyshortcuts', 'Escape');
	end.title += ' (Esc)';
	voiceRow.replaceChildren(mic, h('div', 'c-vb-state', copy, meter.el, wait, paused), h('div', 'c-vb-acts', mute, stop, end));
	const work: Record<string, string> = { execute: s.voiceWorkExecute, read: s.voiceWorkRead, edit: s.voiceWorkEdit, search: s.voiceWorkSearch, fetch: s.voiceWorkFetch, think: s.voiceWorkThink };
	function action(button: HTMLButtonElement, name: IconName, label: string) {
		if (button.dataset.icon === name && button.title === label) return;
		button.dataset.icon = name;
		button.replaceChildren(icon(name, { size: button === mic ? 20 : 18 }));
		if (button === mic && ['refresh-cw', 'message-square', 'pause', 'arrow-up'].includes(name)) {
			button.append(h('span', '', label));
		}
		button.setAttribute('aria-label', label);
		button.title = label;
	}
	function setControl(button: HTMLButtonElement, state: 'disabled' | 'hidden', value: boolean) {
		if (button[state] === value) return;
		// Disabling Retry or hiding Stop would drop focus on the body, losing Escape and M.
		if (value && document.activeElement === button) voiceRow.focus({ preventScroll: true });
		button[state] = value;
	}

	let timer = 0;
	let silent = false;
	const bar: VoiceBar = {
		dispose: () => clearTimeout(timer),
		update() {
			const st = cv.voice.conversation.get();
			const phase = st?.phase ?? 'starting';
			const speaking = !!st?.speaking || hub.speaking.get();
			const busy = cv.busy.get();
			const agent = cv.agentName.get() || s.theAgent;
			const listening = phase === 'listening';
			const muted = phase === 'muted';
			const heard = listening && !!st?.heard;
			const level = Math.min(1, Math.max(0, st?.level ?? 0));
			if (listening && !speaking && !heard && level < 0.001) {
				timer ||= window.setTimeout(() => {
					silent = true;
					bar.update();
				}, SILENT_SECONDS * 1000);
			} else if (timer) {
				clearTimeout(timer);
				timer = 0;
				silent = false;
			}

			let status = s.voiceListening;
			let tip = '';
			if (phase === 'error') {
				const offline = cv.status.get() !== 'online';
				status = offline ? s.statOffline : s.voiceMicUnavailable;
				if (!offline) tip = s.voiceTryAgain;
				action(mic, 'refresh-cw', s.retry);
			} else if (phase === 'starting') {
				status = s.openingMic;
				action(mic, 'mic', status);
			} else if (muted) {
				status = s.voiceMuted;
				action(mic, 'message-square', s.typeInstead);
			} else if (heard) {
				tip = hub.voiceSend.get() === 'tap' ? s.voiceHeardTap : s.voiceHeard;
				action(mic, 'arrow-up', s.voiceSendNow);
			} else if (speaking) {
				status = t(s.voiceSpeaking, { agent });
				tip = s.voiceBargeIn;
				action(mic, 'pause', s.voiceInterrupt);
			} else if (busy) {
				const working = cv.voice.working.get();
				status = work[working] ?? (working ? t(s.voiceWorking, { agent }) : s.voiceWorkThink);
				action(mic, 'audio-lines', s.voiceStopAgent);
			} else {
				if (cv.voice.needsChat.get()) status = s.voiceNeedsChat;
				else if (silent) status = s.noMicSound;
				action(mic, 'audio-lines', s.voiceSendNow);
			}
			if (words.textContent !== status) words.textContent = status;
			if (hint.textContent !== tip) hint.textContent = tip;
			if (mic.dataset.phase !== phase) {
				mic.dataset.phase = phase;
				setControl(mute, 'disabled', phase === 'starting' || phase === 'error');
				mute.setAttribute('aria-pressed', String(muted));
				action(mute, muted ? 'mic-off' : 'mic', muted ? s.voiceUnmute : s.voiceMute);
				mute.title += ' (M)';
				voiceRow.toggleAttribute('data-error', phase === 'error');
				setHidden(paused, !muted && phase !== 'error');
			}
			setControl(mic, 'disabled', phase === 'starting' || (phase === 'error' && cv.status.get() !== 'online'));
			if (words.title !== (st?.problem || status)) words.title = st?.problem || status;
			mic.toggleAttribute('data-heard', heard);
			voiceRow.toggleAttribute('data-silent', silent && !busy);
			meter.update(listening && !speaking ? level : null);
			setHidden(wait, phase !== 'starting' && !(speaking && listening));
			setControl(stop, 'hidden', !busy);
		},
	};
	return bar;
}
