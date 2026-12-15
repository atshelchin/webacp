// "Show as a code": a file of the conversation (an image, a text file, a draft
// attachment) played as a Lumen Code, for another device to receive through its
// camera with no network. The same sender and safeguards as the `lumencode`
// component (src/components/codes.ts): nothing moves before Start, a
// photosensitivity warning (stronger with prefers-reduced-motion), full screen,
// pause / stop; it stops when hidden and is destroyed when the dialog closes.
import { formatSize } from '../chat/index.ts';
import type { LumenPlayer, PlayerStats } from '../lumen/player.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { gButton, h, icon, modal } from './dom.ts';
import '../i18n/i18n-more.ts';

export { dataUrlBytes, imageName } from './data-url.ts';

/** Larger files take minutes to receive this way: they are refused with a clear message. */
export const LUMEN_CHAT_MAX = 1024 * 1024;

function smallButton(iconName: Parameters<typeof icon>[0], label: string, cls: string): HTMLButtonElement {
	const b = h('button', `g-button g-codes-btn ${cls}`);
	b.type = 'button';
	b.dataset.variant = 'secondary';
	b.append(icon(iconName, { size: 16 }), h('span', 'g-codes-btn-text', label));
	return b;
}

type State = 'preparing' | 'idle' | 'playing' | 'paused' | 'error';

export function openLumenDialog(ctx: Ctx, file: { name: string; bytes: Uint8Array }): void {
	const { s } = ctx;
	const cleanups: (() => void)[] = [];
	const m = modal(s.lumenDialogTitle, { size: 'md', closeLabel: s.close, cls: 'c-lumen-dialog', onClose: () => cleanups.splice(0).forEach((fn) => fn()) });
	if (file.bytes.length > LUMEN_CHAT_MAX) {
		const ok = gButton(s.close, 'secondary', () => m.close());
		const note = h('p', 'c-dialog-text c-lumen-big', icon('circle-alert', { size: 16 }), h('span', '', t(s.lumenTooBig, { name: file.name, size: formatSize(file.bytes.length), max: formatSize(LUMEN_CHAT_MAX) })));
		note.setAttribute('role', 'alert');
		m.body.append(note, h('div', 'c-dialog-actions', ok));
		m.show();
		ok.focus();
		return;
	}

	const reduced = matchMedia('(prefers-reduced-motion: reduce)');
	const figure = h('figure', 'g-lumen c-lumen');
	const canvas = h('canvas', 'g-lumen-canvas');
	canvas.setAttribute('role', 'img');
	canvas.setAttribute('aria-label', `${s.lumenLabel}: ${file.name}`);
	const start = h('button', 'g-button g-lumen-start');
	start.type = 'button';
	const scrim = h('div', 'g-lumen-scrim', start);
	const notice = h('p', 'g-lumen-notice');
	const stage = h('div', 'g-lumen-stage', canvas, scrim, notice);
	const toggle = smallButton('pause', s.lumenPause, 'g-lumen-toggle');
	const stop = smallButton('square', s.lumenStop, 'g-lumen-stop');
	const meta = h('span', 'g-lumen-meta');
	const full = h('button', 'g-lumen-full');
	full.type = 'button';
	const bar = h('div', 'g-lumen-bar', toggle, stop, meta, full);
	const warning = h('p', 'g-lumen-warning');
	const hint = h('p', 'g-lumen-hint', s.lumenBrightness);
	const error = h('p', 'g-lumen-error');
	error.setAttribute('role', 'alert');
	error.hidden = true;
	figure.append(stage, bar, warning, hint, error);
	m.body.append(h('p', 'c-dialog-text c-lumen-lead', s.lumenDialogLead), figure);

	let state: State = 'preparing';
	let player: LumenPlayer | null = null;
	let stats: PlayerStats | null = null;
	let wake: { release(): Promise<void> } | null = null;
	let closed = false;

	function render() {
		figure.dataset.state = state;
		const busy = state === 'playing' || state === 'paused';
		scrim.hidden = state !== 'idle';
		start.replaceChildren(icon('play', { size: 18 }), reduced.matches ? s.lumenStartAnyway : s.lumenStart);
		bar.hidden = state === 'error';
		toggle.hidden = stop.hidden = !busy;
		const playing = state === 'playing';
		toggle.replaceChildren(icon(playing ? 'pause' : 'play', { size: 16 }), h('span', 'g-codes-btn-text', playing ? s.lumenPause : s.lumenResume));
		const fs = document.fullscreenElement === figure;
		full.replaceChildren(icon(fs ? 'minimize' : 'maximize', { size: 18 }));
		full.setAttribute('aria-label', fs ? s.lumenExitFullscreen : s.lumenFullscreen);
		full.title = fs ? s.lumenExitFullscreen : s.lumenFullscreen;
		full.hidden = state === 'error' || !document.fullscreenEnabled;
		warning.dataset.strong = String(reduced.matches);
		warning.replaceChildren(icon('triangle-alert', { size: 16 }), h('span', '', `${reduced.matches ? s.lumenReducedMotion : s.lumenFlashes} ${s.lumenPublic}`));
		warning.hidden = state === 'error';
		hint.hidden = !busy;
		notice.textContent = state === 'preparing' ? s.lumenPreparing : state === 'paused' ? s.lumenPaused : '';
		notice.hidden = !notice.textContent;
		const parts = [file.name, formatSize(file.bytes.length)];
		if (stats) parts.push(`${Math.round(stats.fps * 10) / 10} fps · ≈ ${formatSize(Math.round(stats.rate))}/s`);
		meta.textContent = parts.join(' · ');
	}
	function play() {
		if (!player || closed || (state !== 'idle' && state !== 'paused')) return;
		player.play();
		state = 'playing';
		void requestWake();
		render();
	}
	function pause() {
		if (state !== 'playing') return;
		player?.pause();
		state = 'paused';
		releaseWake();
		render();
	}
	function stopPlaying() {
		player?.pause();
		releaseWake();
		if (document.fullscreenElement === figure) void document.exitFullscreen().catch(() => {});
		if (state === 'playing' || state === 'paused') state = 'idle';
		render();
		start.focus();
	}
	async function requestWake() {
		try {
			const lock = await (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen');
			if (lock && state === 'playing' && !closed) wake = lock;
			else void lock?.release();
		} catch {
			// not allowed here: the screen may dim
		}
	}
	function releaseWake() {
		void wake?.release().catch(() => {});
		wake = null;
	}

	start.addEventListener('click', play);
	toggle.addEventListener('click', () => (state === 'playing' ? pause() : play()));
	stop.addEventListener('click', stopPlaying);
	full.addEventListener('click', () => {
		if (document.fullscreenElement === figure) void document.exitFullscreen().catch(() => {});
		else void figure.requestFullscreen?.().catch(() => {});
	});
	const onVisibility = () => document.hidden && pause();
	const onFullscreen = () => {
		render();
		requestAnimationFrame(() => player?.layout());
	};
	document.addEventListener('visibilitychange', onVisibility);
	document.addEventListener('fullscreenchange', onFullscreen);
	reduced.addEventListener('change', render);
	let resizeRaf = 0;
	const ro = new ResizeObserver(() => {
		cancelAnimationFrame(resizeRaf);
		resizeRaf = requestAnimationFrame(() => player?.layout());
	});
	ro.observe(stage);
	cleanups.push(() => {
		closed = true;
		cancelAnimationFrame(resizeRaf);
		ro.disconnect();
		document.removeEventListener('visibilitychange', onVisibility);
		document.removeEventListener('fullscreenchange', onFullscreen);
		reduced.removeEventListener('change', render);
		if (document.fullscreenElement === figure) void document.exitFullscreen().catch(() => {});
		releaseWake();
		player?.destroy();
		player = null;
	});

	render();
	m.show();
	m.heading.tabIndex = -1;
	m.heading.focus();
	// Laid out first: the grid is fitted to the stage's size.
	requestAnimationFrame(async () => {
		try {
			const { LumenPlayer } = await import('../lumen/player.ts');
			if (closed) return;
			const p = new LumenPlayer(canvas, { mode: 'c4', ecc: 'medium', fps: 12 });
			p.onStats = (x) => ((stats = x), render());
			player = p;
			await p.load(file.bytes, file.name);
			if (closed) return p.destroy();
			state = 'idle';
			render();
			start.focus();
		} catch (e) {
			if (closed) return;
			state = 'error';
			error.textContent = e instanceof Error ? e.message : String(e);
			error.hidden = false;
			render();
		}
	});
}
