// Shared by the inline lumencode component and the chat file dialog. The player
// itself is loaded only for a valid payload, never for QR or an oversized file.
import '../i18n/i18n-more.ts';
import type { Strings } from '../i18n/i18n.ts';
import { icon } from '../icons/icons.ts';
import type { LumenPlayer, PlayerSettings, PlayerStats } from '../lumen/player.ts';
import { h } from './layout.ts';

export function codeButton(cls: string, iconName: Parameters<typeof icon>[0], label: string): HTMLButtonElement {
	const b = h('button', `g-button g-codes-btn ${cls}`);
	b.type = 'button';
	b.dataset.variant = 'secondary';
	b.append(icon(iconName, { size: 16 }), h('span', 'g-codes-btn-text', label));
	return b;
}

type LumenState = 'empty' | 'preparing' | 'idle' | 'playing' | 'paused' | 'error';

type Host = 'dialog' | { caption: HTMLElement; settings(): PlayerSettings };

export function lumenControls(el: HTMLElement, s: Strings, formatBytes: (n: number) => string, host: Host) {
	const reduced = matchMedia('(prefers-reduced-motion: reduce)');
	const stage = h('div', 'g-lumen-stage');
	const canvas = h('canvas', 'g-lumen-canvas');
	canvas.setAttribute('role', 'img');
	canvas.setAttribute('aria-label', s.lumenLabel);
	const scrim = h('div', 'g-lumen-scrim');
	const start = h('button', 'g-button g-lumen-start');
	start.type = 'button';
	scrim.append(start);
	const notice = h('p', 'g-lumen-notice');
	stage.append(canvas, scrim, notice);
	const bar = h('div', 'g-lumen-bar');
	const toggle = codeButton('g-lumen-toggle', 'pause', s.lumenPause);
	const stop = codeButton('g-lumen-stop', 'square', s.lumenStop);
	const meta = h('span', 'g-lumen-meta');
	const full = h('button', 'g-lumen-full');
	full.type = 'button';
	bar.append(toggle, stop, meta, full);
	const warning = h('p', 'g-lumen-warning');
	const hint = h('p', 'g-lumen-hint', s.lumenBrightness);
	const error = h('p', 'g-lumen-error');
	error.setAttribute('role', 'alert');
	error.hidden = true;
	el.append(stage, bar, warning, hint);
	if (host !== 'dialog') el.append(host.caption);
	el.append(error);

	let player: LumenPlayer | null = null;
	let state: LumenState = 'empty';
	let info = { name: '', size: 0 };
	let stats: PlayerStats | null = null;
	let wake: { release(): Promise<void> } | null = null;
	let destroyed = false;
	let generation = 0;

	const settings = (): PlayerSettings => host === 'dialog' ? { mode: 'c4', ecc: 'medium', fps: 12 } : host.settings();

	function render(): void {
		el.dataset.state = state;
		const busy = state === 'playing' || state === 'paused';
		scrim.hidden = state !== 'idle';
		start.replaceChildren(icon('play', { size: 18 }), reduced.matches ? s.lumenStartAnyway : s.lumenStart);
		bar.hidden = state === 'empty' || state === 'error';
		toggle.hidden = !busy;
		stop.hidden = !busy;
		const playing = state === 'playing';
		toggle.replaceChildren(icon(playing ? 'pause' : 'play', { size: 16 }), h('span', 'g-codes-btn-text', playing ? s.lumenPause : s.lumenResume));
		const fs = document.fullscreenElement === el;
		full.replaceChildren(icon(fs ? 'minimize' : 'maximize', { size: 18 }));
		full.setAttribute('aria-label', fs ? s.lumenExitFullscreen : s.lumenFullscreen);
		full.title = fs ? s.lumenExitFullscreen : s.lumenFullscreen;
		full.hidden = state === 'empty' || state === 'error' || !document.fullscreenEnabled;
		const strong = reduced.matches;
		warning.dataset.strong = String(strong);
		warning.replaceChildren(icon('triangle-alert', { size: 16 }), h('span', '', `${strong ? s.lumenReducedMotion : s.lumenFlashes} ${s.lumenPublic}`));
		warning.hidden = state === 'empty' || state === 'error';
		hint.hidden = !busy;
		notice.textContent = state === 'preparing' ? s.lumenPreparing : state === 'paused' ? s.lumenPaused : '';
		notice.hidden = !notice.textContent;
		const parts = [info.name, formatBytes(info.size)];
		if (stats) {
			if (host !== 'dialog') parts.push(String(settings().mode).toUpperCase());
			parts.push(`${Math.round(stats.fps * 10) / 10} fps · ≈ ${formatBytes(Math.round(stats.rate))}/s`);
		}
		meta.textContent = state === 'empty' || state === 'error' ? '' : parts.join(' · ');
	}

	function clear(text = ''): void {
		generation++;
		state = text ? 'error' : 'empty';
		error.textContent = text;
		error.hidden = !text;
		player?.pause();
		releaseWake();
		render();
	}

	async function load(bytes: Uint8Array, name: string): Promise<void> {
		if (destroyed) return;
		const gen = ++generation;
		pause();
		error.hidden = true;
		info = { name, size: bytes.length };
		stats = null;
		state = 'preparing';
		render();
		try {
			if (host === 'dialog') {
				canvas.setAttribute('aria-label', `${s.lumenLabel}: ${name}`);
				// Laid out first: the grid is fitted to the stage's size.
				await new Promise(requestAnimationFrame);
				if (gen !== generation) return;
			}
			if (!player) {
				const { LumenPlayer } = await import('../lumen/player.ts');
				if (gen !== generation) return;
				player = new LumenPlayer(canvas, settings());
				player.onStats = (x) => ((stats = x), render());
			} else player.configure(settings());
			await player.load(bytes, name);
			if (gen !== generation) return;
			state = 'idle';
			render();
			if (host === 'dialog') start.focus();
		} catch (e) {
			if (gen === generation) clear(e instanceof Error ? e.message : String(e));
		}
	}

	async function requestWake(): Promise<void> {
		try {
			const lock = await (navigator as unknown as { wakeLock?: { request(t: 'screen'): Promise<{ release(): Promise<void> }> } }).wakeLock?.request('screen');
			if (lock && state === 'playing' && !destroyed && !wake) wake = lock;
			else await lock?.release();
		} catch {
			// not allowed here: the screen may dim
		}
	}
	function releaseWake(): void {
		void wake?.release().catch(() => {});
		wake = null;
	}

	function play(): void {
		if (!player || destroyed || (state !== 'idle' && state !== 'paused')) return;
		player.play();
		state = 'playing';
		void requestWake();
		render();
	}
	function pause(): void {
		if (state !== 'playing') return;
		player?.pause();
		state = 'paused';
		releaseWake();
		render();
	}
	function stopPlaying(): void {
		player?.pause();
		releaseWake();
		if (document.fullscreenElement === el) void document.exitFullscreen().catch(() => {});
		if (state === 'playing' || state === 'paused') state = 'idle';
		render();
		if (host === 'dialog') start.focus();
	}

	start.addEventListener('click', play);
	toggle.addEventListener('click', () => (state === 'playing' ? pause() : play()));
	stop.addEventListener('click', stopPlaying);
	full.addEventListener('click', () => {
		if (document.fullscreenElement === el) void document.exitFullscreen().catch(() => {});
		else void el.requestFullscreen?.().catch(() => {});
	});

	// pause when the tab is hidden or the code is scrolled out of view; stop on removal
	const onVisibility = () => document.hidden && pause();
	const onFullscreen = () => {
		render();
		requestAnimationFrame(() => player?.layout());
	};
	document.addEventListener('visibilitychange', onVisibility);
	document.addEventListener('fullscreenchange', onFullscreen);
	reduced.addEventListener('change', render);
	const io = host === 'dialog' ? null : new IntersectionObserver((entries) => {
		for (const e of entries) if (!e.isIntersecting) pause();
	});
	io?.observe(stage);
	let resizeRaf = 0;
	const ro = new ResizeObserver(() => {
		cancelAnimationFrame(resizeRaf);
		resizeRaf = requestAnimationFrame(() => player?.layout());
	});
	ro.observe(stage);
	function destroy() {
		destroyed = true;
		generation++;
		cancelAnimationFrame(resizeRaf);
		io?.disconnect();
		ro.disconnect();
		document.removeEventListener('visibilitychange', onVisibility);
		document.removeEventListener('fullscreenchange', onFullscreen);
		reduced.removeEventListener('change', render);
		if (document.fullscreenElement === el) void document.exitFullscreen().catch(() => {});
		releaseWake();
		player?.destroy();
		player = null;
	}

	function configure() {
		player?.configure(settings());
		render();
	}

	return { load, clear, configure, destroy };
}
