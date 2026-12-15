// The composer's voice rows: the recording row of a voice message (discard, waveform or the
// no-sound hint, time, send) and the voice-conversation bar. A chunk of its own, loaded with
// the voice code: ./composer.ts shows them while a recording or a voice conversation runs.
import type { Conversation, Hub, VoiceMessageState } from '../chat/types.ts';
import { type Strings, t } from '../i18n/i18n.ts';
import { setHidden } from './composer.ts';
import { type Scope, clock, dots, h, icon, iconButton, text } from './dom.ts';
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
}

export interface RecordingRow {
	update(rec: VoiceMessageState): void;
}

/** The recording row: discard, waveform (or the no-sound hint), time, send. */
export function recordingRowFor(o: VoiceRowsCtx, cv: Conversation): RecordingRow {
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
	const discard = iconButton('x', s.discardRecording, () => cv.voice.discard(), 'c-round c-rec-discard');
	const done = iconButton('arrow-up', s.sendRecording, () => {
		const words = input.value;
		setDraft('');
		void cv.voice.finish(words);
	}, 'c-send c-rec-send');
	recordingRow.replaceChildren(discard, wave, hint, label, done);
	let preparing: boolean | null = null;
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
			if (preparing !== rec.preparing) {
				preparing = rec.preparing;
				discard.disabled = done.disabled = rec.preparing;
				recordingRow.toggleAttribute('data-preparing', rec.preparing);
			}
		},
	};
}

export interface VoiceBar {
	/** Reads the conversation's voice state (the caller's effect subscribes). */
	update(): void;
}

/** The voice-conversation bar: the round mic (send now / interrupt / stop), where things
 * stand in words with a live meter while listening, mute, stop the agent, end. Built once
 * per conversation; every update only patches text, classes and the meter's transforms. */
export function voiceBarFor(o: VoiceRowsCtx, cv: Conversation, sc: Scope): VoiceBar {
	const { s, hub, voiceRow } = o;
	const micIcon = h('span', 'c-vb-icon', icon('mic', { size: 20 }));
	const mic = h('button', 'c-vb-mic', micIcon);
	mic.type = 'button';
	mic.addEventListener('click', () => cv.voice.tap());
	const bars = [h('i'), h('i'), h('i')];
	const meter = h('span', 'c-vb-meter', ...bars);
	meter.setAttribute('aria-hidden', 'true');
	const wait = dots();
	const words = h('span', 'c-vb-status');
	words.setAttribute('aria-live', 'polite');
	const state = h('div', 'c-vb-state', meter, wait, words);
	const mute = iconButton('mic', s.voiceMute, () => cv.voice.toggleMute(), 'c-round c-voice-mute');
	const stop = iconButton('square', s.voiceStopAgent, () => {
		hub.stopSpeaking();
		cv.cancel();
	}, 'c-round c-vb-stop', 14);
	const end = iconButton('x', s.voiceEnd, () => void cv.voice.converse(false), 'c-round c-voice-end');
	voiceRow.replaceChildren(mic, state, h('div', 'c-vb-acts', mute, stop, end));
	const shown = { muted: null as boolean | null, label: '', phase: '', heard: false, meter: '', status: '', mode: '' };
	// No sound at all for a while (a muted or wrong microphone): say so, as the recording row does.
	let silentSince = 0;
	let silentTimer = 0;
	let silent = false;
	sc.add(() => clearTimeout(silentTimer));
	const bar = {
		update() {
			const st = cv.voice.conversation.get();
			const speaking = hub.speaking.get();
			const busy = cv.busy.get();
			const working = cv.voice.working.get();
			const needsChat = cv.voice.needsChat.get();
			const agent = cv.agentName.peek() || s.theAgent;
			const phase = st?.phase ?? 'starting';
			const level = Math.min(1, Math.max(0, st?.level ?? 0));
			const listening = phase === 'listening';
			// digital silence while listening
			if (listening && level < 0.001 && !speaking) {
				if (!silentSince) {
					silentSince = performance.now();
					clearTimeout(silentTimer);
					silentTimer = window.setTimeout(() => {
						if (!mic.isConnected) return;
						silent = true;
						bar.update();
					}, SILENT_SECONDS * 1000);
				}
			} else {
				silentSince = 0;
				silent = false;
				clearTimeout(silentTimer);
			}
			const work: Record<string, string> = { execute: s.voiceWorkExecute, read: s.voiceWorkRead, edit: s.voiceWorkEdit, search: s.voiceWorkSearch, fetch: s.voiceWorkFetch, think: s.voiceWorkThink };
			const status =
				phase === 'error'
					? s.voiceMicUnavailable
					: phase === 'starting'
						? s.voiceStarting
						: phase === 'muted'
							? s.voiceMuted
							: st?.heard && listening && !speaking
								? hub.voiceSend.get() !== 'tap'
									? s.voiceHeard
									: s.voiceHeardTap
								: speaking
								? t(s.voiceSpeaking, { agent })
								: busy
									? (work[working] ?? (working ? t(s.voiceWorking, { agent }) : s.voiceWorkThink))
									: needsChat
										? s.voiceNeedsChat
										: silent
											? s.noMicSound
											: s.voiceListening;
			if (shown.status !== status) {
				shown.status = words.textContent = status;
				words.title = phase === 'error' ? (st?.problem ?? '') : status;
			}
			voiceRow.toggleAttribute('data-silent', silent && listening);
			voiceRow.toggleAttribute('data-error', phase === 'error');
			// a live meter while listening, dots while the agent works or speaks, nothing when muted
			const mode = listening && !speaking ? 'meter' : phase === 'muted' || phase === 'error' ? 'none' : 'dots';
			if (shown.mode !== mode) {
				shown.mode = mode;
				setHidden(meter, mode !== 'meter');
				setHidden(wait, mode !== 'dots');
			}
			if (mode === 'meter') {
				const key = (level * 50).toFixed(0);
				if (key !== shown.meter) {
					shown.meter = key;
					[0.5, 1, 0.7].forEach((f, i) => (bars[i]!.style.transform = `scaleY(${(0.3 + level * 0.7 * f).toFixed(3)})`));
				}
			}
			// the round mic: it sends what was heard, interrupts the voice, or stops the turn
			const label = st?.heard && listening ? s.voiceSendNow : speaking ? s.voiceInterrupt : busy ? s.voiceStopAgent : s.voiceSendNow;
			if (shown.label !== label) {
				shown.label = label;
				mic.setAttribute('aria-label', label);
				mic.title = label;
			}
			if (shown.phase !== phase) {
				shown.phase = phase;
				mic.dataset.phase = phase;
				mic.disabled = mute.disabled = phase === 'error' || phase === 'starting';
			}
			const heard = !!st?.heard && listening;
			if (shown.heard !== heard) {
				shown.heard = heard;
				mic.toggleAttribute('data-heard', heard);
			}
			const isMuted = phase === 'muted';
			if (isMuted !== shown.muted) {
				shown.muted = isMuted;
				mute.firstChild!.replaceWith(icon(isMuted ? 'mic-off' : 'mic', { size: 18 }));
				micIcon.replaceChildren(icon(isMuted ? 'mic-off' : 'mic', { size: 20 }));
				const words = isMuted ? s.voiceUnmute : s.voiceMute;
				mute.setAttribute('aria-label', words);
				mute.title = words;
				mute.setAttribute('aria-pressed', String(isMuted));
			}
			setHidden(stop, !busy);
		},
	};
	return bar;
}
