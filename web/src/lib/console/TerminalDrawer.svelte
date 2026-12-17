<script lang="ts">
	// Dockable end-to-end encrypted remote terminal drawer (`_webacp/manage/terminal/*`).
	import { onMount, untrack } from 'svelte';
	import { lang, ui } from '#lib/i18n.ts';
	import { message, type Chat } from '../demo/chat/chat.svelte.ts';
	import Icon from '../demo/ui/Icon.svelte';

	let { chat, onclose }: { chat: Chat; onclose: () => void } = $props();
	// Bind to the Chat instance that opened this terminal so switching tabs does not hijack it.
	const host = untrack(() => chat);
	const name = $derived(host.info?.name ?? host.device?.name ?? 'computer');
	const t = $derived(ui($lang).terminal);

	let screen: HTMLDivElement;
	let status = $state('Opening…');
	let shellEnded = $state(false);
	let copied = $state(false);
	let fontSize = $state(readFontSize());
	let height = $state(280);
	let maximized = $state(false);
	let dragging = false;
	let startY = 0;
	let startH = 280;

	let activeTerm: InstanceType<typeof import('./xterm.ts').Terminal> | null = null;
	let activeFit: InstanceType<typeof import('./xterm.ts').FitAddon> | null = null;
	let connectShell = () => {};
	function reconnect() {
		connectShell();
	}

	function readFontSize(): number {
		try {
			const n = Number(localStorage.getItem('webacp.termFontSize'));
			return Number.isFinite(n) ? Math.min(18, Math.max(11, n)) : 13;
		} catch {
			return 13;
		}
	}

	onMount(() => {
		status = ui($lang).terminal.opening;
		let closed = false;
		let close = () => {};
		import('./xterm.ts').then(
			(xterm) => {
				if (!closed) close = open(xterm);
			},
			(e) => {
				shellEnded = true;
				status = message(e);
			}
		);
		const onMove = (e: PointerEvent) => {
			if (!dragging) return;
			const next = Math.max(160, Math.min(window.innerHeight * 0.72, startH + (startY - e.clientY)));
			height = Math.round(next);
		};
		const onUp = () => {
			dragging = false;
		};
		window.addEventListener('pointermove', onMove);
		window.addEventListener('pointerup', onUp);
		return () => {
			closed = true;
			window.removeEventListener('pointermove', onMove);
			window.removeEventListener('pointerup', onUp);
			close();
		};
	});

	function startDrag(e: PointerEvent) {
		if (maximized) return;
		dragging = true;
		startY = e.clientY;
		startH = height;
	}

	let sessionId = '';
	let disposed = false;

	function changeFontSize(delta: number) {
		fontSize = Math.min(18, Math.max(11, fontSize + delta));
		try {
			localStorage.setItem('webacp.termFontSize', String(fontSize));
		} catch {
			// ignore
		}
		if (activeTerm && activeFit) {
			activeTerm.options.fontSize = fontSize;
			activeFit.fit();
			if (sessionId) host.terminalResize(sessionId, activeTerm.cols, activeTerm.rows);
		}
	}

	function clearTerm() {
		activeTerm?.clear();
		activeTerm?.focus();
	}

	async function copyTerm() {
		if (!activeTerm) return;
		let text = activeTerm.getSelection();
		if (!text) {
			const buf = activeTerm.buffer.active;
			const lines: string[] = [];
			for (let i = 0; i < buf.length; i++) {
				const line = buf.getLine(i)?.translateToString(true);
				if (line !== undefined) lines.push(line);
			}
			while (lines.length && !lines[lines.length - 1]) lines.pop();
			text = lines.join('\n');
		}
		if (!text) return;
		try {
			await navigator.clipboard.writeText(text);
			copied = true;
			setTimeout(() => (copied = false), 1500);
		} catch {
			// clipboard unavailable
		}
	}

	function open({ Terminal, FitAddon }: typeof import('./xterm.ts')) {
		const term = new Terminal({
			fontFamily: "'SF Mono', ui-monospace, 'JetBrains Mono', Menlo, Consolas, monospace",
			fontSize,
			cursorBlink: true,
			scrollback: 5000,
			theme: { background: '#14161b', foreground: '#ececef' }
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(screen);
		fit.fit();
		activeTerm = term;
		activeFit = fit;
		sessionId = '';
		disposed = false;

		const startSession = () => {
			if (disposed || sessionId) return;
			shellEnded = false;
			status = ui($lang).terminal.opening;
			host
				.openTerminal(term.cols, term.rows, {
					output: (bytes) => term.write(bytes),
					exit: (code) => {
						status = ui($lang).terminal.ended(code);
						sessionId = '';
						shellEnded = true;
					}
				})
				.then(
					(opened) => {
						if (disposed) {
							host.closeTerminal(opened);
							return;
						}
						sessionId = opened;
						shellEnded = false;
						status = '';
						term.focus();
					},
					(e) => {
						if (!disposed) {
							shellEnded = true;
							status = message(e);
						}
					}
				);
		};

		connectShell = startSession;
		startSession();
		const typed = term.onData((data) => sessionId && host.terminalInput(sessionId, data));
		const resized = new ResizeObserver(() => {
			fit.fit();
			if (sessionId) host.terminalResize(sessionId, term.cols, term.rows);
		});
		resized.observe(screen);
		return () => {
			disposed = true;
			activeTerm = null;
			activeFit = null;
			connectShell = () => {};
			resized.disconnect();
			typed.dispose();
			if (sessionId) host.closeTerminal(sessionId);
			sessionId = '';
			term.dispose();
		};
	}
</script>

<section class="drawer terminal" class:maximized aria-label={t.title}>
	<div class="resizer" role="separator" aria-orientation="horizontal" onpointerdown={startDrag}></div>
	<div class="bar">
		<span class="title"><Icon name="terminal" size={14} /> <strong>{t.title}</strong></span>
		<span class="hint demo-truncate">{name} · {t.encrypted}</span>
		{#if status}<span class="status">{status}</span>{/if}
		{#if shellEnded}
			<button type="button" class="pill-btn" onclick={reconnect}><Icon name="reload" size={12} /> <span>{t.reconnect}</span></button>
		{/if}
		<span class="spacer"></span>
		<button type="button" class="tool-btn font-btn" onclick={() => changeFontSize(-1)} disabled={fontSize <= 11} aria-label={t.fontSmaller} title={t.fontSmaller}>A−</button>
		<button type="button" class="tool-btn font-btn" onclick={() => changeFontSize(1)} disabled={fontSize >= 18} aria-label={t.fontLarger} title={t.fontLarger}>A+</button>
		<button type="button" class="tool-btn" onclick={() => void copyTerm()} aria-label={copied ? t.copied : t.copySelection} title={copied ? t.copied : t.copySelection}>
			<Icon name={copied ? 'check' : 'copy'} size={13} />
		</button>
		<button type="button" class="tool-btn" onclick={clearTerm} aria-label={t.clear} title={t.clear}>
			<Icon name="trash" size={13} />
		</button>
		<button type="button" class="tool-btn" onclick={() => (maximized = !maximized)} aria-label={maximized ? t.restore : t.expand} title={maximized ? t.restore : t.expand}>
			<Icon name="expand" size={14} />
		</button>
		<button type="button" class="tool-btn" onclick={onclose} aria-label={t.close} title={t.close}>
			<Icon name="x" size={15} />
		</button>
	</div>
	<div
		class="screen"
		bind:this={screen}
		role="application"
		aria-label={t.title}
		tabindex="-1"
		onpointerdown={() => {
			if (activeTerm) activeTerm.focus();
			else screen?.focus({ preventScroll: true });
		}}
		style:height={maximized ? '100%' : `${height}px`}
	></div>
</section>

<style>
	.drawer {
		position: relative;
		display: flex;
		flex-direction: column;
		border-top: 1px solid var(--line-strong);
		background: #14161b;
		color: #ececef;
		flex-shrink: 0;
	}
	.drawer.maximized {
		position: absolute;
		inset: 56px 0 0 0;
		z-index: 15;
	}
	.resizer {
		height: 5px;
		cursor: ns-resize;
		background: transparent;
		position: absolute;
		top: -3px;
		left: 0;
		right: 0;
		z-index: 2;
	}
	.resizer:hover {
		background: var(--accent);
	}
	.bar {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 6px 12px;
		background: #1d2027;
		border-bottom: 1px solid #2b2f3a;
		font-size: 12.5px;
	}
	.title {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: #ececef;
	}
	.hint {
		color: #9ca1ad;
		font-family: var(--mono);
		font-size: 11.5px;
		min-width: 0;
	}
	.status {
		color: #f0c674;
		font-family: var(--mono);
		font-size: 12px;
	}
	.spacer {
		flex: 1;
	}
	.tool-btn {
		all: unset;
		cursor: pointer;
		display: grid;
		place-items: center;
		width: 26px;
		height: 26px;
		border-radius: 5px;
		color: #9ca1ad;
	}
	.tool-btn:hover:not(:disabled) {
		background: #2b2f3a;
		color: #fff;
	}
	.tool-btn:disabled {
		opacity: 0.35;
		cursor: default;
	}
	.font-btn {
		width: auto;
		padding: 0 6px;
		font-family: var(--mono);
		font-size: 11px;
		font-weight: 600;
	}
	.pill-btn {
		all: unset;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 5px;
		padding: 3px 9px;
		border-radius: 999px;
		background: #2b2f3a;
		color: #ececef;
		font-size: 11.5px;
		font-weight: 550;
	}
	.pill-btn:hover {
		background: #3a404f;
	}
	.screen {
		flex: 1;
		min-height: 120px;
		padding: 6px 8px;
		overflow: hidden;
	}
</style>
