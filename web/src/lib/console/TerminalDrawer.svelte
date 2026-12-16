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
	let height = $state(280);
	let maximized = $state(false);
	let dragging = false;
	let startY = 0;
	let startH = 280;

	onMount(() => {
		status = ui($lang).terminal.opening;
		let closed = false;
		let close = () => {};
		import('./xterm.ts').then(
			(xterm) => {
				if (!closed) close = open(xterm);
			},
			(e) => (status = message(e))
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

	function open({ Terminal, FitAddon }: typeof import('./xterm.ts')) {
		const term = new Terminal({
			fontFamily: "'SF Mono', ui-monospace, 'JetBrains Mono', Menlo, Consolas, monospace",
			fontSize: 13,
			cursorBlink: true,
			scrollback: 5000,
			theme: { background: '#14161b', foreground: '#ececef' }
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(screen);
		fit.fit();
		let id = '';
		let disposed = false;
		host
			.openTerminal(term.cols, term.rows, {
				output: (bytes) => term.write(bytes),
				exit: (code) => {
					status = ui($lang).terminal.ended(code);
					id = '';
				}
			})
			.then(
				(opened) => {
					if (disposed) {
						host.closeTerminal(opened);
						return;
					}
					id = opened;
					status = '';
					term.focus();
				},
				(e) => {
					if (!disposed) status = message(e);
				}
			);
		const typed = term.onData((data) => id && host.terminalInput(id, data));
		const resized = new ResizeObserver(() => {
			fit.fit();
			if (id) host.terminalResize(id, term.cols, term.rows);
		});
		resized.observe(screen);
		return () => {
			disposed = true;
			resized.disconnect();
			typed.dispose();
			if (id) host.closeTerminal(id);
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
		<span class="spacer"></span>
		<button type="button" class="tool-btn" onclick={() => (maximized = !maximized)} aria-label={maximized ? t.restore : t.expand} title={maximized ? t.restore : t.expand}>
			<Icon name="expand" size={14} />
		</button>
		<button type="button" class="tool-btn" onclick={onclose} aria-label={t.close} title={t.close}>
			<Icon name="x" size={15} />
		</button>
	</div>
	<div class="screen" bind:this={screen} style:height={maximized ? '100%' : `${height}px`}></div>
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
	.tool-btn:hover {
		background: #2b2f3a;
		color: #fff;
	}
	.screen {
		flex: 1;
		min-height: 120px;
		padding: 6px 8px;
		overflow: hidden;
	}
</style>
