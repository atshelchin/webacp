<script lang="ts">
	// A terminal on the computer (webacp DESIGN.md §16.6): its own shell, as if
	// you had logged in there. Encrypted end to end; it closes with this view.
	import { onMount } from 'svelte';
	import { message, type Console } from './console.svelte.ts';

	let { app, name, onclose }: { app: Console; name: string; onclose: () => void } = $props();
	let screen: HTMLDivElement;
	let status = $state('Opening…');

	onMount(() => {
		// xterm.js is loaded when a terminal opens, not with the console.
		let closed = false;
		let close = () => {};
		import('./xterm.ts').then(
			(xterm) => {
				if (!closed) close = open(xterm);
			},
			(e) => (status = message(e))
		);
		return () => {
			closed = true;
			close();
		};
	});

	function open({ Terminal, FitAddon }: typeof import('./xterm.ts')) {
		const term = new Terminal({
			fontFamily: "ui-monospace, 'SF Mono', Menlo, monospace",
			fontSize: 13,
			cursorBlink: true,
			scrollback: 5000,
			theme: { background: '#1e1f24', foreground: '#e6e6e8' }
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(screen);
		fit.fit();
		let id = '';
		let disposed = false;
		app
			.openTerminal(term.cols, term.rows, {
				output: (bytes) => term.write(bytes),
				exit: (code) => {
					status = `The shell ended${code !== null ? ` (${code})` : ''}.`;
					id = '';
				}
			})
			.then(
				(opened) => {
					if (disposed) {
						app.closeTerminal(opened);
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
		const typed = term.onData((data) => id && app.terminalInput(id, data));
		const resized = new ResizeObserver(() => {
			fit.fit();
			if (id) app.terminalResize(id, term.cols, term.rows);
		});
		resized.observe(screen);
		return () => {
			disposed = true;
			resized.disconnect();
			typed.dispose();
			if (id) app.closeTerminal(id);
			term.dispose();
		};
	}
</script>

<div class="terminal">
	<div class="bar">
		<strong>Terminal</strong>
		<span class="hint">{name} · encrypted end to end · it closes with this page</span>
		{#if status}<span class="status">{status}</span>{/if}
		<span class="spacer"></span>
		<button class="link" onclick={onclose}>Close</button>
	</div>
	<div class="screen" bind:this={screen}></div>
</div>

<style>
	.terminal {
		margin-top: 14px;
		border-radius: 10px;
		overflow: hidden;
		border: 1px solid var(--line);
		background: #1e1f24;
	}
	.bar {
		display: flex;
		align-items: center;
		gap: 10px;
		padding: 6px 10px;
		background: var(--code-head);
		color: var(--code-fg);
		font-size: 13px;
	}
	.hint {
		color: var(--code-muted);
	}
	.status {
		color: #f0c674;
	}
	.spacer {
		flex: 1;
	}
	.screen {
		height: 420px;
		padding: 6px;
	}
</style>
