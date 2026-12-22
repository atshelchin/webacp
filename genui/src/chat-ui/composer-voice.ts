// The composer's voice rows: the recording row of a voice message (discard, waveform or the
// no-sound hint, time, send) and the voice-conversation bar. A chunk of its own, loaded with
// the voice code: ./composer.ts shows them while a recording or a voice conversation runs.
import { permissionOptionLabel } from '../../../clients/ts/agent-words.ts';
import { MIN_SECONDS } from '../chat/voice-base.ts';
import type { Conversation, Hub, VoiceMessageState } from '../chat/types.ts';
import { type Strings, t } from '../i18n/i18n.ts';
import { setHidden } from './composer.ts';
import { type IconName, clock, gButton, h, icon, iconButton, permissionOrder, text } from './dom.ts';
import '../i18n/i18n-more.ts';

/** The waveform's bars (the engine keeps the last 48 levels). */
const BARS = 48;
/** A recording this long with nothing but digital silence: say so. */
const SILENT_SECONDS = 3;
/** A call says it has heard nothing only after this long, and only until the microphone has picked
 * up anything at all: a phone's noise suppression makes a quiet room exact silence (Android). */
const CALL_SILENT_SECONDS = 6;

/** What the rows use of the composer. */
export interface VoiceRowsCtx {
	s: Strings;
	lang: 'en' | 'zh';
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

/** Phones (and any narrow window) get the call on the whole screen; wider ones keep it where the message box is. */
const PHONE = '(max-width: 700px)';

/** The call's picture: a sphere that breathes while it listens, swells with the person's voice and with its own. */
function orb(cls: string) {
	const el = h('div', `c-orb ${cls}`, h('i', 'c-orb-glow'), h('i', 'c-orb-body'), h('i', 'c-orb-shine'));
	el.setAttribute('aria-hidden', 'true');
	return el;
}

type Look = 'starting' | 'listening' | 'hearing' | 'thinking' | 'speaking' | 'muted' | 'error';

/**
 * The voice call. Its controls are built once per call and only patched while it runs (a node rebuilt between
 * a press and its release would lose the click). Two views of the same call: in the message box (a dock: a
 * small picture, what is going on and what is said, the buttons) and, on phones, the whole screen (a large
 * picture, captions, three round buttons), which folds back into the dock to read the conversation.
 */
export function voiceBarFor(o: VoiceRowsCtx, cv: Conversation): VoiceBar {
	const { s, hub, voiceRow } = o;
	const work: Record<string, string> = { execute: s.voiceWorkExecute, read: s.voiceWorkRead, edit: s.voiceWorkEdit, search: s.voiceWorkSearch, fetch: s.voiceWorkFetch, think: s.voiceWorkThink, show: s.voiceWorkShow };
	/** The one action the moment calls for: send what was said, interrupt, stop the agent, or try again. */
	const primary = () => cv.voice.tap();

	// ---- The dock (in the message box) ----
	const dockOrb = orb('c-orb-sm');
	const dockStatus = h('span', 'c-vb-status');
	const dockCaption = h('span', 'c-vb-caption');
	const dockCopy = h('div', 'c-vb-copy', dockStatus, dockCaption);
	dockStatus.setAttribute('role', 'status');
	dockCaption.setAttribute('aria-hidden', 'true');
	const dockMain = callButton('audio-lines', s.voiceSendNow, primary, 'c-vb-main', 18);
	const dockMute = callButton('mic', s.voiceMute, () => cv.voice.toggleMute(), 'c-round c-voice-mute');
	const dockEnd = iconButton('phone', s.voiceEnd, o.hangUp, 'c-round c-voice-end');
	const expand = iconButton('maximize', s.voiceBackToCall, () => setFolded(false), 'c-round c-vb-expand', 17);
	dockMute.setAttribute('aria-keyshortcuts', 'M');
	dockEnd.setAttribute('aria-keyshortcuts', 'Escape');
	dockEnd.title += ' (Esc)';
	voiceRow.replaceChildren(dockOrb, dockCopy, h('div', 'c-vb-acts', dockMain, dockMute, expand, dockEnd));

	// ---- The whole screen (phones) ----
	const stage = h('div', 'c-call');
	stage.setAttribute('role', 'dialog');
	stage.setAttribute('aria-label', s.voiceConversation);
	stage.tabIndex = -1;
	const fold = iconButton('chevron-down', s.voiceShowChat, () => setFolded(true), 'c-call-fold', 22);
	const name = h('span', 'c-call-name');
	const timer = h('span', 'c-call-time');
	const top = h('div', 'c-call-top', fold, h('div', 'c-call-title', name, timer), h('span', 'c-call-pad'));
	const bigOrb = orb('c-orb-lg');
	const status = h('p', 'c-call-status');
	const caption = h('p', 'c-call-caption');
	const words = h('div', 'c-call-words', status, caption);
	// Only the state is announced: the captions are what is being said aloud (or what the person says).
	status.setAttribute('role', 'status');
	caption.setAttribute('aria-hidden', 'true');
	const ask = h('div', 'c-call-ask');
	ask.hidden = true;
	const mute = callButton('mic', s.voiceMute, () => cv.voice.toggleMute(), 'c-call-btn c-call-mute', 26);
	const stageMain = callButton('square', s.voiceInterrupt, primary, 'c-call-btn c-call-main', 26);
	const end = iconButton('phone', s.voiceEnd, o.hangUp, 'c-call-btn c-call-end', 26);
	// Something the agent put in the conversation meanwhile (a block to look at or use): one tap away.
	const showNew = h('button', 'c-call-new', icon('sparkles', { size: 15 }), h('span', 'c-call-new-text'));
	showNew.type = 'button';
	showNew.hidden = true;
	showNew.addEventListener('click', () => setFolded(true));
	const blocks = () => cv.items.peek().reduce((n, i) => n + (i.kind === 'ui' ? 1 : 0), 0);
	let seenBlocks = blocks();
	const labelled = (b: HTMLButtonElement) => h('div', 'c-call-ctl', b, h('span', 'c-call-ctl-label'));
	const controls = h('div', 'c-call-controls', labelled(mute), labelled(stageMain), labelled(end));
	stage.append(top, h('div', 'c-call-center', bigOrb, words), showNew, ask, controls);
	stage.addEventListener('keydown', (e) => {
		if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.repeat) return;
		if (e.key === 'Escape') o.hangUp();
		else if (e.key.toLowerCase() === 'm') cv.voice.toggleMute();
		else return;
		e.preventDefault();
		e.stopPropagation();
	});
	document.body.append(stage);

	const phone = window.matchMedia(PHONE);
	let folded = false;
	const placeStage = () => {
		const show = phone.matches && !folded;
		const shown = stage.hasAttribute('data-open');
		voiceRow.toggleAttribute('data-foldable', phone.matches);
		if (show === shown) return;
		stage.toggleAttribute('data-open', show);
		document.documentElement.toggleAttribute('data-call-screen', show);
		if (show) stage.focus({ preventScroll: true });
		else if (stage.contains(document.activeElement)) voiceRow.focus({ preventScroll: true });
	};
	function setFolded(on: boolean) {
		folded = on;
		// Folded to read the conversation: what is in it now has been seen.
		if (on) (seenBlocks = blocks()), (showNew.hidden = true);
		placeStage();
	}
	phone.addEventListener('change', placeStage);

	function action(button: HTMLButtonElement, iconName: IconName, label: string, withText: boolean, size: number) {
		if (button.dataset.icon === iconName && button.title === label) return;
		button.dataset.icon = iconName;
		button.replaceChildren(icon(iconName, { size }));
		if (withText) button.append(h('span', '', label));
		button.setAttribute('aria-label', label);
		button.title = label;
		// Under a call-screen button: one short line (a second line lifted the whole row on an iPhone).
		const tag = button.parentElement?.querySelector('.c-call-ctl-label');
		const short = label === s.voiceStopAgent ? s.voiceStopShort : label;
		if (tag && tag.textContent !== short) tag.textContent = short;
	}
	const setText = (el: HTMLElement, value: string) => {
		if (el.textContent !== value) el.textContent = value;
	};
	function setControl(button: HTMLButtonElement, state: 'disabled' | 'hidden', value: boolean) {
		if (button[state] === value) return;
		// Disabling Retry or hiding a button would drop focus on the body, losing Escape and M.
		if (value && document.activeElement === button) (stage.hasAttribute('data-open') ? stage : voiceRow).focus({ preventScroll: true });
		button[state] = value;
		// Its place on the call screen stays, empty (the buttons beside it never move).
		if (state === 'hidden' && button.parentElement?.classList.contains('c-call-ctl')) button.parentElement.toggleAttribute('data-empty', value);
	}

	// ---- What the agent asks while on the call (a permission): answered here, or aloud ----
	let asked: number | null = null;
	function paintAsk() {
		const item = cv.waitingItem.get();
		const agent = cv.agentName.get() || s.theAgent;
		const key = item ? item.id : null;
		if (key === asked) return;
		asked = key;
		if (!item) {
			ask.hidden = true;
			return ask.replaceChildren();
		}
		ask.hidden = false;
		if (item.kind !== 'permission') {
			ask.replaceChildren(h('p', 'c-call-ask-head', s.voiceNeedsChat), gButton(s.voiceShowChat, 'secondary', () => setFolded(true)));
			return;
		}
		const options = h('div', 'c-call-ask-options');
		// Yes first, then No; "always" last and quieter (a call is no time to widen what it may do).
		for (const opt of permissionOrder(item.options)) {
			const b = gButton(permissionOptionLabel(o.lang, opt.name, opt.kind), opt.kind === 'allow_once' ? 'primary' : opt.kind.startsWith('reject') ? 'secondary' : 'ghost', () => cv.answerPermission(item.id, opt.optionId));
			b.dataset.kind = opt.kind;
			options.append(b);
		}
		ask.replaceChildren(
			h('p', 'c-call-ask-head', icon('shield', { size: 15 }), h('span', '', t(s.permWants, { agent }))),
			h('p', 'c-call-ask-what', item.title),
			options,
			h('p', 'c-call-ask-hint', s.voiceSayYesNo),
		);
	}

	// ---- Every frame while the call runs: the pictures follow the voices; the caption follows what is said ----
	let raf = 0;
	let mic = 0;
	let out = 0;
	let saying = '';
	const startedAt = performance.now();
	let lastSecond = -1;
	const frame = () => {
		raf = requestAnimationFrame(frame);
		const live = cv.voice.live();
		mic = mic * 0.7 + Math.min(1, live.mic * 2.2) * 0.3;
		if (live.mic > 0.002 && !micProven) {
			micProven = true;
			bar.update();
		}
		out = out * 0.7 + live.out * 0.3;
		const level = Math.max(mic, out).toFixed(3);
		for (const el of [dockOrb, bigOrb]) el.style.setProperty('--l', level);
		if (live.saying !== saying) {
			saying = live.saying;
			bar.update();
		}
		const second = Math.floor((performance.now() - startedAt) / 1000);
		if (second !== lastSecond) {
			lastSecond = second;
			setText(timer, clock(second));
			// The seconds a long piece of work has taken so far, in the status.
			if (workingSince) bar.update();
		}
	};
	raf = requestAnimationFrame(frame);

	let timerSilent = 0;
	let silent = false;
	/** The microphone picked up something in this call: it works, whatever silence follows. */
	let micProven = false;
	/** When the agent's present piece of work (thinking, a tool) began; 0 when it is not working. */
	let workingSince = 0;
	const bar: VoiceBar = {
		dispose() {
			cancelAnimationFrame(raf);
			clearTimeout(timerSilent);
			phone.removeEventListener('change', placeStage);
			document.documentElement.removeAttribute('data-call-screen');
			// Hung up: the call screen goes down rather than vanishing (at once when motion is reduced).
			if (stage.hasAttribute('data-open') && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
				stage.setAttribute('data-leaving', '');
				setTimeout(() => stage.remove(), 200);
			} else stage.remove();
		},
		update() {
			const st = cv.voice.conversation.get();
			const phase = st?.phase ?? 'starting';
			const speaking = !!st?.speaking || hub.speaking.get();
			const busy = cv.busy.get();
			const agent = cv.agentName.get() || s.theAgent;
			const listening = phase === 'listening';
			const heard = listening && !!st?.heard;
			const partial = st?.partial ?? '';
			const said = st?.said ?? '';
			if (listening && !micProven && !speaking && !heard && !busy && (st?.level ?? 0) < 0.001) {
				timerSilent ||= window.setTimeout(() => {
					silent = true;
					bar.update();
				}, CALL_SILENT_SECONDS * 1000);
			} else if (timerSilent) {
				clearTimeout(timerSilent);
				timerSilent = 0;
				silent = false;
			}

			let look: Look = 'listening';
			let state = s.voiceListening;
			let text = '';
			let you = false;
			let want: [IconName, string] | null = null;
			// No call is running while it failed: no time counting up either.
			timer.hidden = phase === 'error';
			if (phase === 'error') {
				look = 'error';
				const offline = cv.status.get() !== 'online';
				state = offline ? s.statOffline : st?.problem || s.voiceMicUnavailable;
				// How to fix it, only when it is the browser's permission (the problem says the rest).
				text = !offline && st?.blocked ? s.micBlockedHow : '';
				want = ['refresh-cw', s.retry];
			} else if (phase === 'starting') {
				look = 'starting';
				state = s.openingMic;
			} else if (phase === 'muted') {
				look = 'muted';
				state = s.voiceMuted;
			} else if (heard) {
				look = 'hearing';
				state = hub.voiceSend.get() === 'tap' ? s.voiceHeardTap : s.voiceListening;
				text = partial;
				you = true;
				want = ['arrow-up', s.voiceSendNow];
			} else if (cv.waitingItem.get()?.kind === 'permission' && !speaking) {
				// It waits for the person: no "thinking", no Stop (the card's own buttons answer it).
				look = 'listening';
				state = t(s.voiceWaitsForYou, { agent });
			} else if (speaking && st?.ducked) {
				// The person may be talking over it: the reading is lowered, the screen listens.
				look = 'hearing';
				state = s.voiceHearingYou;
				text = saying;
				want = ['square', s.voiceInterrupt];
			} else if (speaking) {
				look = 'speaking';
				state = t(s.voiceSpeaking, { agent });
				text = saying;
				want = ['square', s.voiceInterrupt];
			} else if (busy) {
				look = 'thinking';
				const working = cv.voice.working.get();
				state = work[working] ?? (working ? t(s.voiceWorking, { agent }) : s.voiceWorkThink);
				const took = workingSince ? Math.floor((performance.now() - workingSince) / 1000) : 0;
				if (took >= 4) state = `${state} · ${t(s.voiceSeconds, { n: took })}`;
				text = said;
				you = !!said;
				want = ['square', s.voiceStopAgent];
			} else if (cv.voice.needsChat.get()) {
				state = s.voiceNeedsChat;
			} else if (silent) {
				state = s.voiceNothingHeard;
			}

			if (look !== 'thinking') workingSince = 0;
			else workingSince ||= performance.now();
			for (const el of [dockOrb, bigOrb]) if (el.dataset.look !== look) el.dataset.look = look;
			stage.dataset.look = look;
			voiceRow.dataset.look = look;
			setText(status, state);
			setText(caption, text);
			caption.toggleAttribute('data-you', you);
			setText(dockStatus, state);
			setText(dockCaption, text);
			dockCaption.hidden = !text;
			dockCaption.toggleAttribute('data-you', you);
			setText(name, agent);

			// The main buttons: the one action this moment calls for (hidden when there is none).
			if (want) {
				action(dockMain, want[0], want[1], true, 18);
				action(stageMain, want[0], want[1], false, 26);
			}
			setControl(dockMain, 'hidden', !want);
			setControl(stageMain, 'hidden', !want);
			dockMain.dataset.kind = stageMain.dataset.kind = want?.[0] ?? '';
			const muted = phase === 'muted';
			for (const b of [dockMute, mute]) {
				setControl(b, 'disabled', phase === 'starting' || phase === 'error');
				b.setAttribute('aria-pressed', String(muted));
				action(b, muted ? 'mic-off' : 'mic', muted ? s.voiceUnmute : s.voiceMute, false, b === mute ? 26 : 18);
			}
			action(end, 'phone', s.voiceEnd, false, 26);
			const endTag = end.parentElement?.querySelector('.c-call-ctl-label');
			if (endTag) setText(endTag as HTMLElement, s.voiceHangUp);
			setControl(dockMain, 'disabled', phase === 'starting' || (phase === 'error' && cv.status.get() !== 'online'));
			setControl(stageMain, 'disabled', dockMain.disabled);
			voiceRow.toggleAttribute('data-error', phase === 'error');
			voiceRow.toggleAttribute('data-silent', silent && !busy);
			paintAsk();
			const fresh = blocks() - seenBlocks;
			showNew.hidden = fresh <= 0 || !ask.hidden;
			if (fresh > 0) setText(showNew.lastElementChild as HTMLElement, t(s.voiceNewInChat, { agent }));
			placeStage();
		},
	};
	return bar;
}
