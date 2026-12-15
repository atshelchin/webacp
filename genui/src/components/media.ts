import { P } from '../core/protocol.ts';
import type { ComponentDef, Ctx } from '../core/registry.ts';
import { h, setText, tokens } from './layout.ts';

// URLs arrive already validated by the renderer (`url` props: https, same-origin
// relative, data:image base64 for images, the app's origin allowlist); a refused
// URL arrives as undefined and nothing is loaded. The players draw their own
// controls over a real <audio>/<video> (no `controls`, never autoplay), so media
// keys and OS integration keep working.

const ratio = P.enum(['auto', 'square', 'landscape', 'wide', 'portrait'], { default: 'auto', doc: 'aspect ratio: 1:1, 4:3, 16:9, 3:4' });
const caption = P.string({ doc: 'text under the media' });

function setSrc(media: HTMLImageElement | HTMLMediaElement, src: string | undefined): void {
	if (src) media.setAttribute('src', src);
	else media.removeAttribute('src');
	media.closest('figure')!.toggleAttribute('data-empty', !src);
}

// ---- Icons and controls -------------------------------------------------------------

const ICONS: Record<string, string> = {
	play: 'M7.5 5.5v13a1 1 0 0 0 1.5.86l11-6.5a1 1 0 0 0 0-1.72l-11-6.5A1 1 0 0 0 7.5 5.5z',
	pause: 'M7 5h3a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm7 0h3a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-3a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z',
	replay: 'M4 12a8 8 0 1 0 2.34-5.66L4 9M4 4.5V9h4.5',
	download: 'M12 4v11m-5-5 5 5 5-5M5 20h14',
	volume: 'M11 5 6 9H3v6h3l5 4zM15.5 8.5a5 5 0 0 1 0 7M18.5 5.5a9 9 0 0 1 0 13',
	muted: 'M11 5 6 9H3v6h3l5 4zM16 9l6 6m0-6-6 6',
	captions: 'M3 7a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM10.5 10.3a2 2 0 1 0 0 3.4M16.5 10.3a2 2 0 1 0 0 3.4',
	expand: 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5',
	collapse: 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5',
	alert: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0zM12 7.5V13M12 16.5h.01',
};

function icon(name: string): SVGSVGElement {
	const NS = 'http://www.w3.org/2000/svg';
	const svg = document.createElementNS(NS, 'svg');
	svg.setAttribute('viewBox', '0 0 24 24');
	svg.setAttribute('class', name === 'play' || name === 'pause' ? 'g-icon g-icon-solid' : 'g-icon');
	svg.setAttribute('aria-hidden', 'true');
	svg.appendChild(document.createElementNS(NS, 'path')).setAttribute('d', ICONS[name]);
	return svg;
}

/** Sets a control's icon and accessible name. */
function show(b: HTMLElement, name: string, label: string): void {
	if (b.dataset.icon !== name) (b.dataset.icon = name), b.replaceChildren(icon(name));
	b.setAttribute('aria-label', label);
}

function control(cls: string, name: string, label: string): HTMLButtonElement {
	const b = h('button', `g-media-btn ${cls}`);
	b.type = 'button';
	show(b, name, label);
	return b;
}

function errorNote(text: string): HTMLElement {
	const p = h('p', 'g-player-error');
	p.append(icon('alert'), text);
	return p;
}

// ---- Shared player core -------------------------------------------------------------

/** m:ss (h:mm:ss from an hour); unknown → –:––. */
function clock(s: number): string {
	if (!Number.isFinite(s)) return '–:––';
	s = Math.max(0, Math.floor(s));
	const [hh, m, ss] = [Math.floor(s / 3600), Math.floor(s / 60) % 60, String(s % 60).padStart(2, '0')];
	return hh ? `${hh}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

const RATES = [1, 1.25, 1.5, 2, 0.75];
/** The GenUI player that is playing: starting another one pauses it. */
let current: HTMLMediaElement | null = null;
/** Per player element: loads a (validated) source or shows the error state. */
const loaders = new WeakMap<Element, (src: string | undefined) => void>();

const toggle = (m: HTMLMediaElement) => (m.paused || m.ended ? void m.play()?.catch(() => {}) : m.pause());

function rateButton(media: HTMLMediaElement): HTMLButtonElement {
	const b = h('button', 'g-media-btn g-rate');
	b.type = 'button';
	const sync = () => {
		b.textContent = `${media.playbackRate}×`;
		b.setAttribute('aria-label', `Playback speed ${media.playbackRate}×`);
	};
	b.addEventListener('click', () => (media.playbackRate = media.defaultPlaybackRate = RATES[(RATES.indexOf(media.playbackRate) + 1) % RATES.length]));
	media.addEventListener('ratechange', sync);
	sync();
	return b;
}

/** Wires `media` to its player `root`: data-state (idle|playing|paused|ended|error) and
 * data-waiting, one player at a time, the progress (`--p` on root, redrawn by a
 * requestAnimationFrame loop that runs only while playing), the time readout and the
 * `seek` slider (pointer drag + keys). Removal stops playback, and so does hiding the
 * player (its node or an ancestor `visible: false`, a tab switched away): nobody could
 * reach its pause button. It does not resume when shown again. */
function wire(ctx: Ctx, root: HTMLElement, media: HTMLMediaElement, seek: HTMLElement, time: HTMLElement, onState: (s: string) => void, onPaint?: () => void) {
	let raf = 0;
	const paint = () => {
		const [t, d] = [media.currentTime, media.duration];
		root.style.setProperty('--p', (d > 0 && Number.isFinite(d) ? Math.min(1, t / d) : 0).toFixed(4));
		onPaint?.();
		const text = `${clock(t)} / ${clock(d)}`;
		if (time.textContent === text) return;
		time.textContent = text;
		seek.setAttribute('aria-valuemax', String(Number.isFinite(d) ? Math.floor(d) : 0));
		seek.setAttribute('aria-valuenow', String(Math.floor(t)));
		seek.setAttribute('aria-valuetext', `${clock(t)} of ${clock(d)}`);
	};
	const loop = () => (paint(), (raf = media.paused ? 0 : requestAnimationFrame(loop)));
	const stop = () => (cancelAnimationFrame(raf), (raf = 0));
	const state = (s: string) => {
		root.dataset.state = s;
		root.removeAttribute('data-waiting');
		onState(s);
		paint();
	};
	const on = (type: string, fn: () => void) => media.addEventListener(type, fn);
	on('play', () => {
		if (current && current !== media) current.pause();
		current = media;
		state('playing');
		raf ||= requestAnimationFrame(loop);
	});
	on('pause', () => {
		if (current === media) current = null;
		stop();
		state(media.ended ? 'ended' : 'paused');
	});
	on('ended', () => state('ended'));
	on('error', () => state('error'));
	on('waiting', () => root.setAttribute('data-waiting', ''));
	for (const t of ['playing', 'canplay', 'seeked']) on(t, () => root.removeAttribute('data-waiting'));
	for (const t of ['loadedmetadata', 'durationchange', 'timeupdate', 'seeked', 'progress', 'emptied']) on(t, paint);

	seek.tabIndex = 0;
	seek.setAttribute('role', 'slider');
	seek.setAttribute('aria-label', 'Seek');
	seek.setAttribute('aria-valuemin', '0');
	const seekTo = (t: number) => {
		if (Number.isFinite(media.duration)) (media.currentTime = Math.max(0, Math.min(media.duration, t))), paint();
	};
	const at = (e: PointerEvent, r = seek.getBoundingClientRect()) => ((e.clientX - r.left) / r.width) * media.duration;
	seek.addEventListener('pointerdown', (e) => e.button || (seek.setPointerCapture(e.pointerId), seekTo(at(e))));
	seek.addEventListener('pointermove', (e) => seek.hasPointerCapture(e.pointerId) && seekTo(at(e)));
	seek.addEventListener('keydown', (e) => {
		const t = { ArrowLeft: media.currentTime - 5, ArrowRight: media.currentTime + 5, Home: 0, End: media.duration }[e.key];
		if (t !== undefined) e.preventDefault(), seekTo(t);
	});
	// Losing its box (display: none here or above) resizes the player to nothing.
	const shown = new ResizeObserver(() => media.paused || (root.checkVisibility?.() ?? root.getClientRects().length > 0) || media.pause());
	shown.observe(root);
	ctx.onCleanup(() => (shown.disconnect(), stop(), media.pause(), current === media && (current = null)));
	return { state, seekTo };
}

// ---- Waveform -----------------------------------------------------------------------

const PEAKS = 200;
/** Decoded peaks per URL, least recently used first (at most 8). */
const peakCache = new Map<string, number[]>();

/** Deterministic speech-like envelope seeded by the URL (syllables with smooth attack and
 * decay, short pauses between words): the waveform until, or instead of, real peaks. */
function pseudoPeaks(key: string): number[] {
	let s = 2166136261;
	for (let i = 0; i < key.length; i++) s = Math.imul(s ^ key.charCodeAt(i), 16777619);
	const rnd = () => {
		s = (s + 0x6d2b79f5) | 0;
		let t = Math.imul(s ^ (s >>> 15), 1 | s);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
	const out: number[] = [];
	let [level, target, left] = [0, 0, 0];
	for (let i = 0; i < PEAKS; i++) {
		if (--left <= 0) {
			const pause = rnd() < 0.22;
			target = pause ? 0.03 : 0.3 + rnd() * 0.7;
			left = pause ? 2 + rnd() * 5 : 3 + rnd() * 8;
		}
		level += (target - level) * 0.4;
		out.push(level * Math.min(1, (i + 1) / 8, (PEAKS - i) / 8) * (0.7 + 0.3 * rnd()));
	}
	return out;
}

/** Peaks being fetched, per URL: players of the same file share one request, which is
 * aborted only when every one of them has given up. */
const peakJobs = new Map<string, { peaks: Promise<number[]>; users: number; abort: AbortController }>();

async function decodePeaks(url: string, signal: AbortSignal): Promise<number[]> {
	const res = await fetch(url, { signal });
	const size = Number(res.headers.get('content-length'));
	if (!res.ok || !(size > 0 && size <= 8 << 20)) throw (void res.body?.cancel(), new Error('skipped'));
	// An offline context decodes without audio hardware (nothing to close) and resamples to 8 kHz.
	const data = (await new OfflineAudioContext(1, 1, 8000).decodeAudioData(await res.arrayBuffer())).getChannelData(0);
	const step = data.length / PEAKS;
	const peaks: number[] = [];
	for (let i = 0; i < PEAKS; i++) {
		const [a, b] = [Math.floor(i * step), Math.min(data.length, Math.max(Math.floor(i * step) + 1, Math.floor((i + 1) * step)))];
		let sum = 0;
		for (let j = a; j < b; j++) sum += data[j] * data[j];
		peaks.push(Math.sqrt(sum / Math.max(1, b - a)));
	}
	const max = Math.max(...peaks) || 1;
	return peaks.map((p) => p / max);
}

/** RMS peaks of a same-origin file of at most 8 MB (by Content-Length); rejects otherwise. */
function realPeaks(url: string, signal: AbortSignal): Promise<number[]> {
	const cached = peakCache.get(url);
	if (cached) {
		peakCache.delete(url);
		peakCache.set(url, cached);
		return Promise.resolve(cached);
	}
	let job = peakJobs.get(url);
	if (!job) {
		const abort = new AbortController();
		const peaks = decodePeaks(url, abort.signal).then((p) => {
			peakCache.set(url, p);
			if (peakCache.size > 8) peakCache.delete(peakCache.keys().next().value!);
			return p;
		});
		const created = (job = { peaks, users: 0, abort });
		peaks.then(
			() => peakJobs.get(url) === created && peakJobs.delete(url),
			() => peakJobs.get(url) === created && peakJobs.delete(url),
		);
		peakJobs.set(url, job);
	}
	const shared = job;
	shared.users++;
	return new Promise((resolve, reject) => {
		const leave = () => {
			if (--shared.users === 0 && peakJobs.get(url) === shared) peakJobs.delete(url), shared.abort.abort();
			reject(new DOMException('aborted', 'AbortError'));
		};
		if (signal.aborted) return leave();
		signal.addEventListener('abort', leave, { once: true });
		shared.peaks.then(
			(p) => (signal.removeEventListener('abort', leave), resolve(p)),
			(e) => (signal.removeEventListener('abort', leave), reject(e)),
		);
	});
}

// ---- Components -----------------------------------------------------------------------

export const media: ComponentDef[] = [
	{
		type: 'image',
		summary: 'Image (lazy-loaded).',
		children: 'none',
		props: {
			src: P.url('image', { required: true }),
			alt: P.string({ default: '', doc: 'describe the image; "" if decorative' }),
			ratio,
			fit: P.enum(['cover', 'contain'], { default: 'cover', doc: 'how it fills a fixed ratio' }),
			caption,
		},
		create() {
			const el = h('figure', 'g-media g-image');
			const img = h('img', 'g-image-img');
			img.loading = 'lazy';
			img.decoding = 'async';
			img.referrerPolicy = 'no-referrer';
			img.addEventListener('error', () => el.setAttribute('data-empty', ''));
			el.append(img, h('figcaption', 'g-media-caption'));
			return el;
		},
		update(el, p, changed) {
			const img = el.firstElementChild as HTMLImageElement;
			if (changed.has('alt')) img.alt = p.alt ?? '';
			if (changed.has('src')) setSrc(img, p.src);
			if (changed.has('caption')) setText(el.lastElementChild as HTMLElement, p.caption);
			tokens(el, p, changed, ['ratio', 'fit']);
		},
	},
	{
		type: 'audio',
		summary: 'Audio player: play button, waveform to seek, time, speed. Never autoplays.',
		children: 'none',
		props: {
			src: P.url('media', { required: true }),
			title: P.string({ doc: 'small label on the player border' }),
			caption,
			download: P.boolean({ default: false, doc: 'show a download button' }),
		},
		create(ctx) {
			const el = h('figure', 'g-media g-audio');
			const box = h('fieldset', 'g-player');
			const a = h('audio', 'g-audio-el');
			a.preload = 'metadata';
			const play = control('g-play', 'play', 'Play');
			const wave = h('div', 'g-wave');
			const time = h('span', 'g-time');
			const dl = h('a', 'g-media-btn g-download');
			Object.assign(dl, { download: '', rel: 'noopener' });
			dl.setAttribute('aria-label', 'Download');
			dl.append(icon('download'));
			box.append(h('legend', 'g-player-title'), play, wave, time, rateButton(a), dl, errorNote('Audio could not be loaded'), a);
			el.append(box, h('figcaption', 'g-media-caption'));
			play.addEventListener('click', () => toggle(a));
			const { state } = wire(ctx, box, a, wave, time, (s) => {
				show(play, s === 'playing' ? 'pause' : 'play', s === 'playing' ? 'Pause' : 'Play');
				box.disabled = s === 'error';
			});

			// Bars: about one per 6 px; the played layer is a copy clipped at --p.
			let peaks: number[] = [];
			let count = 0;
			const draw = () => {
				const row = h('div', 'g-wave-bars');
				for (let i = 0; i < count; i++) {
					const lo = Math.floor((i * peaks.length) / count);
					const hi = Math.max(lo + 1, Math.floor(((i + 1) * peaks.length) / count));
					row.appendChild(h('span', 'g-wave-bar')).style.setProperty('--h', Math.max(...peaks.slice(lo, hi)).toFixed(3));
				}
				const done = row.cloneNode(true) as HTMLElement;
				done.classList.add('g-wave-done');
				wave.replaceChildren(row, done);
			};
			const ro = new ResizeObserver(() => {
				const n = Math.max(24, Math.min(80, Math.floor(wave.clientWidth / 6)));
				if (n !== count) (count = n), draw();
			});
			ro.observe(wave);
			// Real peaks: same-origin files only, fetched once the player nears the viewport.
			let abort: AbortController | undefined;
			const io = new IntersectionObserver(
				(entries) => {
					if (!entries.some((e) => e.isIntersecting) || box.dataset.state === 'error') return;
					io.disconnect();
					const signal = (abort = new AbortController()).signal;
					realPeaks(a.getAttribute('src')!, signal).then((p) => signal.aborted || ((peaks = p), draw()), () => {}); // on failure keep the pseudo-waveform
				},
				{ rootMargin: '200px' },
			);
			ctx.onCleanup(() => (ro.disconnect(), io.disconnect(), abort?.abort()));
			loaders.set(el, (src) => {
				abort?.abort();
				io.disconnect();
				setSrc(a, src);
				state(src ? 'idle' : 'error');
				peaks = (src && peakCache.get(src)) || pseudoPeaks(src ?? '');
				if (count) draw();
				if (src && !peakCache.has(src) && new URL(src, location.href).origin === location.origin) io.observe(box);
			});
			return el;
		},
		update(el, p, changed) {
			const box = el.firstElementChild as HTMLFieldSetElement;
			const dl = box.querySelector('a')!;
			if (changed.has('title')) setText(box.firstElementChild as HTMLElement, p.title);
			if (changed.has('caption')) setText(el.lastElementChild as HTMLElement, p.caption);
			if (p.title) box.removeAttribute('aria-label');
			else box.setAttribute('aria-label', p.caption || 'Audio');
			if (changed.has('src')) loaders.get(el)!(p.src);
			dl.hidden = !(p.download && p.src);
			if (dl.hidden) dl.removeAttribute('href');
			else dl.href = p.src;
		},
	},
	{
		type: 'video',
		summary: 'Video player with its own controls (keyboard, captions, full screen); never autoplays.',
		children: 'none',
		props: {
			src: P.url('media', { required: true }),
			poster: P.url('image', { doc: 'image shown before playing' }),
			ratio: P.enum(['square', 'landscape', 'wide', 'portrait'], { default: 'wide' }),
			caption,
			captions: P.url('media', { doc: 'WebVTT subtitles' }),
		},
		create(ctx) {
			const el = h('figure', 'g-media g-video');
			const box = h('div', 'g-vplayer');
			box.tabIndex = -1; // a click on the picture focuses the player, so its keys work
			box.setAttribute('role', 'group');
			const v = h('video', 'g-video-el');
			v.preload = 'metadata';
			v.playsInline = true;
			const big = control('g-vbig', 'play', 'Play');
			const seek = h('div', 'g-vseek');
			seek.append(h('span', 'g-vseek-rail'), h('span', 'g-vseek-thumb'));
			const play = control('g-vplay', 'play', 'Play');
			const mute = control('g-vmute', 'volume', 'Mute');
			const vol = Object.assign(h('input', 'g-vvolume'), { type: 'range', min: '0', max: '1', step: '0.05', value: '1' });
			vol.setAttribute('aria-label', 'Volume');
			const volume = h('span', 'g-vvol');
			volume.append(mute, vol);
			const time = h('span', 'g-time');
			const cc = control('g-vcc', 'captions', 'Captions');
			const fs = control('g-vfs', 'expand', 'Full screen');
			const bar = h('div', 'g-vbar');
			bar.append(seek, play, volume, time, rateButton(v), cc, fs);
			const cue = h('div', 'g-vcue'); // the active caption, drawn above the controls
			box.append(v, cue, big, h('span', 'g-vspin'), errorNote('Video could not be loaded'), bar);
			el.append(box, h('figcaption', 'g-media-caption'));

			// Controls hide 2.5 s after the last pointer move while playing.
			let idle = 0;
			let tapToWake = false;
			const wake = () => {
				box.removeAttribute('data-idle');
				clearTimeout(idle);
				if (!v.paused) idle = window.setTimeout(() => box.setAttribute('data-idle', ''), 2500);
			};
			box.addEventListener('pointermove', wake);
			box.addEventListener('pointerdown', (e) => ((tapToWake = e.pointerType === 'touch' && box.hasAttribute('data-idle')), wake()));
			box.addEventListener('pointerleave', (e) => e.pointerType === 'mouse' && !v.paused && box.setAttribute('data-idle', ''));
			ctx.onCleanup(() => clearTimeout(idle));
			// Ended: the centred Replay is the one affordance (CSS hides the bar's button meanwhile).
			const onState = (s: string) => {
				const [name, label] = s === 'playing' ? ['pause', 'Pause'] : ['play', 'Play'];
				show(play, name, label);
				show(big, s === 'ended' ? 'replay' : name, s === 'ended' ? 'Replay' : label);
				if (s === 'ended' && document.activeElement === play) big.focus({ preventScroll: true });
				wake();
			};
			const buffered = () => {
				let end = 0;
				for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime + 0.5) end = v.buffered.end(i);
				box.style.setProperty('--b', (v.duration > 0 && Number.isFinite(v.duration) ? Math.min(1, end / v.duration) : 0).toFixed(4));
			};
			const { state, seekTo } = wire(ctx, box, v, seek, time, onState, buffered);
			loaders.set(el, (src) => (setSrc(v, src), state(src ? 'idle' : 'error')));

			const fsApi = document.fullscreenEnabled && typeof box.requestFullscreen === 'function';
			const fsVideo = !fsApi && 'webkitEnterFullscreen' in v; // iPhone: only the video itself can go full screen
			fs.hidden = !fsApi && !fsVideo;
			const fullscreen = () => {
				if (document.fullscreenElement === box) void document.exitFullscreen().catch(() => {});
				else if (fsApi) void box.requestFullscreen().catch(() => {});
				else if (fsVideo) (v as unknown as { webkitEnterFullscreen(): void }).webkitEnterFullscreen();
			};
			box.addEventListener('fullscreenchange', () => {
				const on = document.fullscreenElement === box;
				show(fs, on ? 'collapse' : 'expand', on ? 'Exit full screen' : 'Full screen');
			});
			const setVolume = (x: number) => ((v.volume = Math.max(0, Math.min(1, x))), (v.muted = !v.volume));
			v.addEventListener('volumechange', () => {
				const off = v.muted || !v.volume;
				show(mute, off ? 'muted' : 'volume', off ? 'Unmute' : 'Mute');
				vol.value = String(off ? 0 : v.volume);
			});
			mute.addEventListener('click', () => (v.muted || !v.volume ? setVolume(v.volume || 1) : (v.muted = true)));
			vol.addEventListener('input', () => setVolume(+vol.value));
			cc.setAttribute('aria-pressed', 'true');
			cc.addEventListener('click', () => cc.setAttribute('aria-pressed', String(!(cue.hidden = !cue.hidden))));
			for (const b of [play, big]) b.addEventListener('click', () => toggle(v));
			fs.addEventListener('click', fullscreen);
			v.addEventListener('click', () => (box.focus({ preventScroll: true }), tapToWake || toggle(v))); // a tap on hidden controls only reveals them
			v.addEventListener('dblclick', fullscreen);

			// Keys act only while focus is inside the player; focused buttons and the volume slider keep their own keys.
			const keys: Record<string, () => void> = {
				' ': () => toggle(v), k: () => toggle(v), m: () => mute.click(), f: fullscreen, c: () => cc.hidden || cc.click(),
				ArrowLeft: () => seekTo(v.currentTime - 5), ArrowRight: () => seekTo(v.currentTime + 5),
				ArrowUp: () => setVolume((v.muted ? 0 : v.volume) + 0.1), ArrowDown: () => setVolume((v.muted ? 0 : v.volume) - 0.1),
			};
			box.addEventListener('keydown', (e) => {
				wake();
				const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
				const t = e.target as HTMLElement;
				if (!keys[key] || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
				if ((t === vol && key.startsWith('Arrow')) || (key === ' ' && t.tagName === 'BUTTON')) return;
				e.preventDefault();
				keys[key]();
			});
			return el;
		},
		update(el, p, changed) {
			const box = el.firstElementChild as HTMLElement;
			const v = box.firstElementChild as HTMLVideoElement;
			if (changed.has('src')) loaders.get(el)!(p.src);
			if (changed.has('poster')) {
				if (p.poster) v.poster = p.poster;
				else v.removeAttribute('poster');
			}
			if (changed.has('caption')) {
				setText(el.lastElementChild as HTMLElement, p.caption);
				box.setAttribute('aria-label', p.caption || 'Video');
			}
			if (changed.has('captions')) {
				const cue = box.querySelector<HTMLElement>('.g-vcue')!;
				cue.textContent = '';
				v.querySelector('track')?.remove();
				if (p.captions) {
					const t = v.appendChild(Object.assign(h('track', ''), { kind: 'subtitles', label: 'Captions', src: p.captions }));
					t.track.mode = 'hidden'; // loads cues and fires cuechange without the browser drawing them
					t.addEventListener('cuechange', () => (cue.textContent = [...(t.track.activeCues ?? [])].map((c) => (c as VTTCue).text.replace(/<[^>]*>/g, '')).join('\n')));
				}
				box.querySelector<HTMLElement>('.g-vcc')!.hidden = !p.captions;
			}
			tokens(el, p, changed, ['ratio']);
		},
	},
];
