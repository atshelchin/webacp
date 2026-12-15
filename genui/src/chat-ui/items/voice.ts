// A voice message the person sent: play / pause, bars that fill with the
// playback, and the time. The bars are the clip's real loudness when its WAV is
// kept (read once, cached by clip), else a calm decorative pattern. After a
// reload without the audio the button is disabled and says "not kept".
// Built once per clip: the play button is never replaced while it plays.
import type { UserItem } from '../../chat/types.ts';
import { unbase64 } from '../../chat/voice-base.ts';
import type { Strings } from '../../i18n/i18n.ts';
import { t } from '../../i18n/i18n.ts';
import { clock, h, icon } from '../dom.ts';

const BARS = 32;
type Clip = NonNullable<UserItem['audio']>;
// The ends of two clips are often identical silence. Key by the immutable recording.
const peaksCache = new WeakMap<Clip, number[]>();

/** A pattern for clips whose samples cannot be read (heights 0.3–0.9). */
const DECORATIVE = Array.from({ length: BARS }, (_, i) => 0.3 + 0.6 * Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.45)));

/** Loudness per bar (0.12–1) of a 16-bit PCM WAV, or null when it is not one. */
export function wavPeaks(bytes: Uint8Array, bars = BARS): number[] | null {
	if (bytes.length < 44) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const tag = (at: number) => String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!);
	if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null;
	let at = 12;
	let bits = 0;
	let channels = 1;
	let data: [number, number] | null = null;
	while (at + 8 <= bytes.length) {
		const id = tag(at);
		const size = view.getUint32(at + 4, true);
		if (id === 'fmt ') {
			if (size < 16 || at + 24 > bytes.length) return null;
			if (view.getUint16(at + 8, true) !== 1) return null; // PCM only
			channels = Math.max(1, view.getUint16(at + 10, true));
			bits = view.getUint16(at + 22, true);
		} else if (id === 'data') {
			data = [at + 8, Math.min(size, bytes.length - at - 8)];
			break;
		}
		at += 8 + size + (size % 2);
	}
	if (bits !== 16 || !data) return null;
	const frames = Math.floor(data[1] / (2 * channels));
	if (frames < bars) return null;
	const out: number[] = [];
	let loudest = 0;
	for (let b = 0; b < bars; b++) {
		const from = Math.floor((b * frames) / bars);
		const to = Math.floor(((b + 1) * frames) / bars);
		// Every few samples is enough for a peak shape.
		const step = Math.max(1, Math.floor((to - from) / 400));
		let peak = 0;
		for (let f = from; f < to; f += step) peak = Math.max(peak, Math.abs(view.getInt16(data[0] + f * 2 * channels, true)));
		out.push(peak);
		loudest = Math.max(loudest, peak);
	}
	if (!loudest) return out.map(() => 0.12);
	return out.map((p) => 0.12 + 0.88 * Math.sqrt(p / loudest));
}

export function peaksOf(audio: Clip): number[] | null {
	if (!audio.data || (audio.mime && audio.mime !== 'audio/wav')) return null;
	const known = peaksCache.get(audio);
	if (known) return known;
	try {
		const peaks = wavPeaks(unbase64(audio.data));
		if (peaks) peaksCache.set(audio, peaks);
		return peaks;
	} catch {
		return null;
	}
}

export interface VoiceBubble {
	el: HTMLElement;
	dispose(): void;
}

export function voiceBubble(a: Clip, s: Strings): VoiceBubble {
	const play = h('button', 'c-voice-play');
	play.type = 'button';
	const bars = Array.from({ length: BARS }, () => h('i'));
	const seek = h('input', 'c-voice-seek');
	seek.type = 'range';
	seek.value = '0';
	seek.setAttribute('aria-label', s.voiceSeek);
	const wave = h('div', 'c-voice-bars', ...bars, seek);
	const time = h('span', 'c-voice-time');
	const el = h('div', 'c-voice', play, wave, time);
	let audio: HTMLAudioElement | null = null;
	let playing = false;
	let lost = !a.url;
	let raf = 0;
	let done = -1;
	let shownTime = '';

	const paintBars = (heights: number[]) => bars.forEach((b, i) => (b.style.height = `${Math.round(heights[i]! * 100)}%`));
	paintBars(DECORATIVE);
	// The real shape: read after the thread has been laid out.
	const shape = setTimeout(() => {
		const peaks = peaksOf(a);
		if (peaks) {
			paintBars(peaks);
			el.dataset.peaks = 'real';
		}
	}, 0);

	const duration = () => (audio && Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : a.seconds);
	function paint() {
		const at = audio?.currentTime ?? 0;
		const total = Math.max(duration(), 0.1);
		const progress = Math.min(1, at / total);
		const percent = Math.round(progress * 100);
		if (seek.valueAsNumber !== percent) seek.valueAsNumber = percent;
		const n = Math.round(progress * BARS);
		if (n !== done) {
			for (let i = 0; i < BARS; i++) bars[i]!.toggleAttribute('data-done', i < n);
			done = n;
		}
		const words = lost ? s.voiceNotKept : clock(playing || at > 0 ? at : a.seconds);
		if (words !== shownTime) time.textContent = shownTime = words;
		const value = clock(at) + ' / ' + clock(total);
		if (seek.getAttribute('aria-valuetext') !== value) seek.setAttribute('aria-valuetext', value);
	}
	function paintButton() {
		play.replaceChildren(icon(playing ? 'pause' : 'play', { size: 15 }));
		play.setAttribute('aria-label', playing ? s.voicePause : t(s.voicePlay, { time: clock(a.seconds) }));
		play.setAttribute('aria-pressed', String(playing));
		seek.disabled = play.disabled = lost;
		play.title = lost ? s.voiceNotKeptHint : '';
		el.toggleAttribute('data-lost', lost);
		el.toggleAttribute('data-playing', playing);
	}
	const frame = () => {
		paint();
		if (playing) raf = requestAnimationFrame(frame);
	};
	function ensureAudio(): HTMLAudioElement {
		if (audio) return audio;
		const au = new Audio(a.url);
		au.preload = 'auto';
		au.onplay = () => {
			playing = true;
			paintButton();
			cancelAnimationFrame(raf);
			raf = requestAnimationFrame(frame);
		};
		au.onpause = () => {
			playing = false;
			cancelAnimationFrame(raf);
			paintButton();
			paint();
		};
		au.onended = () => {
			playing = false;
			au.currentTime = 0;
			cancelAnimationFrame(raf);
			paintButton();
			paint();
		};
		au.onerror = () => {
			playing = false;
			lost = true;
			cancelAnimationFrame(raf);
			paintButton();
			paint();
		};
		return (audio = au);
	}
	play.addEventListener('click', () => {
		if (lost) return;
		const au = ensureAudio();
		if (au.paused) void au.play().catch(() => {});
		else au.pause();
	});
	// Native range handles touch, pointer capture and keyboard seeking.
	seek.addEventListener('input', () => {
		const au = ensureAudio();
		const move = () => {
			au.currentTime = seek.valueAsNumber * duration() / 100;
			paint();
		};
		if (au.readyState) move();
		else au.onloadedmetadata = move;
	});
	paintButton();
	paint();
	return {
		el,
		dispose() {
			clearTimeout(shape);
			cancelAnimationFrame(raf);
			audio?.pause();
			audio = null;
		},
	};
}
