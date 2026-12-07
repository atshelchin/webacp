<script lang="ts">
	// A voice conversation, full screen: it listens until the person pauses,
	// sends what they said as audio, reads the reply aloud as it streams,
	// then listens again. Tap the orb to send early or to interrupt the voice.
	import Icon from './Icon.svelte';
	import PermissionCard from './PermissionCard.svelte';
	import type { Chat } from './chat.svelte.ts';
	import { Mic, Recorder, Turns } from './voice.ts';
	let { chat }: { chat: Chat } = $props();

	type Phase = 'starting' | 'listening' | 'sending' | 'waiting' | 'muted' | 'error';
	let phase = $state<Phase>('starting');
	let level = $state(0);
	let problem = $state('');
	let mic: Mic | null = null;
	let recorder: Recorder | null = null;
	let turns = new Turns();
	let heard = $state(false);
	let frame = 0;
	let wasBusy = false;

	const permission = $derived(chat.waitingPermissions[0]);
	// A form, a device request or a widget answer the person must give in the chat.
	const needsChat = $derived(chat.items.some((i) => (i.kind === 'form' && i.values === undefined && i.rpcId !== undefined) || (i.kind === 'device' && !i.outcome && i.rpcId !== undefined)));
	const lastTool = $derived(chat.items.findLast((i) => i.kind === 'tool'));
	const voiceName = $derived(chat.voiceOut === 'computer' && chat.speechEngine ? `${chat.speechEngine} on ${chat.info?.name ?? 'your computer'}` : 'this browser');

	async function start() {
		try {
			mic = new Mic();
			await mic.open();
			listen();
			loop();
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
			phase = 'error';
		}
	}

	function listen() {
		if (!mic?.stream) return;
		recorder = new Recorder(mic.stream);
		turns = new Turns();
		heard = false;
		phase = 'listening';
	}

	async function send() {
		if (!recorder) return;
		const current = recorder;
		recorder = null;
		phase = 'sending';
		try {
			const recording = await current.finish();
			wasBusy = false;
			phase = 'waiting';
			chat.send('', [], recording);
		} catch (error) {
			problem = error instanceof Error ? error.message : String(error);
			listen();
		}
	}

	function loop() {
		const now = mic?.level() ?? 0;
		level = level * 0.6 + now * 0.4;
		if (phase === 'listening' && recorder) {
			if (turns.feed(now)) send();
			heard = turns.heard;
			if (recorder && recorder.seconds > 120) send();
		} else if (phase === 'waiting') {
			if (chat.busy || chat.speaking) wasBusy = true;
			// The turn is over and the reply has been said: listen again.
			else if (wasBusy && !permission) listen();
		}
		frame = requestAnimationFrame(loop);
	}

	function tapOrb() {
		if (chat.speaking) {
			chat.speaker.stop(); // interrupt; listening resumes when the turn ends
			if (!chat.busy) listen();
		} else if (phase === 'listening' && heard) {
			send();
		}
	}

	function toggleMute() {
		if (phase === 'muted') return listen();
		recorder?.cancel();
		recorder = null;
		phase = 'muted';
	}

	function close() {
		cancelAnimationFrame(frame);
		recorder?.cancel();
		mic?.close();
		chat.setVoiceMode(false);
	}

	$effect(() => {
		start();
		return () => {
			cancelAnimationFrame(frame);
			recorder?.cancel();
			mic?.close();
		};
	});

	const status = $derived.by(() => {
		if (phase === 'error') return 'The microphone is not available';
		if (phase === 'starting') return 'Starting the microphone…';
		if (phase === 'muted') return 'Muted';
		if (permission) return 'Waiting for you';
		if (chat.speaking) return 'Speaking — tap to interrupt';
		if (phase === 'sending' || (phase === 'waiting' && chat.phase === 'starting')) return 'Sending…';
		if (phase === 'waiting') return chat.busy ? 'Thinking…' : '…';
		return heard ? 'Listening — pause or tap to send' : 'Listening…';
	});
	const scale = $derived(phase === 'listening' ? 1 + Math.min(level, 1) * 0.35 : 1);
</script>

<div class="voice" role="dialog" aria-modal="true" aria-label="Voice conversation">
	<div class="top">
		<span class="who">{chat.agentName || chat.agent?.name || 'Agent'}</span>
		<span class="engine" title="Who reads the replies (change it in Settings)"><Icon name="speaker" size={13} /> {voiceName}</span>
	</div>

	<div class="stage">
		<button
			class="orb {phase}"
			class:speaking={chat.speaking}
			class:thinking={phase === 'waiting' && chat.busy && !chat.speaking}
			style:transform="scale({scale})"
			onclick={tapOrb}
			aria-label={chat.speaking ? 'Interrupt' : 'Send now'}
		>
			<span class="core"></span>
		</button>
		<div class="status" aria-live="polite">{status}</div>
		{#if chat.speaking && chat.caption}
			<p class="caption">{chat.caption}</p>
		{:else if phase === 'waiting' && chat.busy && lastTool?.kind === 'tool' && lastTool.status !== 'completed'}
			<p class="caption dim">{lastTool.title}</p>
		{:else if problem}
			<p class="caption bad">{problem}</p>
		{/if}

		{#if permission}
			<div class="ask"><PermissionCard item={permission} agent={chat.agentName || 'The agent'} onanswer={(id) => chat.answer(permission, id)} /></div>
		{:else if needsChat}
			<div class="ask note">
				{chat.agentName || 'The agent'} needs something from you in the chat.
				<button onclick={close}>Show the chat</button>
			</div>
		{/if}
	</div>

	<div class="controls">
		<button class="ctl" class:on={phase === 'muted'} onclick={toggleMute} aria-label={phase === 'muted' ? 'Unmute' : 'Mute'} disabled={phase === 'error' || phase === 'starting'}>
			<Icon name={phase === 'muted' ? 'mic-off' : 'mic'} size={22} />
		</button>
		{#if chat.busy}
			<button class="ctl" onclick={() => (chat.speaker.stop(), chat.cancel())} aria-label="Stop the agent"><Icon name="stop" size={18} /></button>
		{/if}
		<button class="ctl end" onclick={close} aria-label="End the voice conversation"><Icon name="x" size={22} /></button>
	</div>
</div>

<style>
	.voice {
		position: fixed;
		inset: 0;
		z-index: 40;
		background: var(--bg);
		display: flex;
		flex-direction: column;
		padding: max(16px, env(safe-area-inset-top)) 20px max(20px, env(safe-area-inset-bottom));
		animation: rise 0.2s ease-out;
	}
	@keyframes rise {
		from {
			opacity: 0;
			transform: translateY(12px);
		}
	}
	.top {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
		font-size: 14px;
	}
	.who {
		font-weight: 600;
	}
	.engine {
		display: inline-flex;
		align-items: center;
		gap: 5px;
		color: var(--muted);
		font-size: 12.5px;
		min-width: 0;
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.stage {
		flex: 1;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 22px;
		min-height: 0;
	}
	.orb {
		all: unset;
		cursor: pointer;
		width: min(46vw, 200px);
		aspect-ratio: 1;
		border-radius: 50%;
		display: grid;
		place-items: center;
		background: radial-gradient(circle at 35% 30%, #9fc2ff, #3d63e6 55%, #1e2f8a);
		box-shadow: 0 20px 60px -20px color-mix(in srgb, var(--accent) 70%, transparent);
		transition: transform 0.09s linear;
	}
	.orb .core {
		width: 38%;
		aspect-ratio: 1;
		border-radius: 50%;
		background: rgba(255, 255, 255, 0.18);
	}
	.orb.thinking {
		animation: breathe 1.8s ease-in-out infinite;
	}
	.orb.speaking .core {
		animation: talk 0.6s ease-in-out infinite alternate;
	}
	.orb.muted,
	.orb.error {
		filter: grayscale(1);
		opacity: 0.6;
	}
	@keyframes breathe {
		50% {
			transform: scale(0.92);
			filter: brightness(1.1);
		}
	}
	@keyframes talk {
		to {
			width: 64%;
			background: rgba(255, 255, 255, 0.32);
		}
	}
	.status {
		font-size: 16px;
		font-weight: 550;
	}
	.caption {
		margin: 0;
		max-width: 560px;
		text-align: center;
		font-size: 17px;
		line-height: 1.5;
		color: var(--text);
		display: -webkit-box;
		-webkit-line-clamp: 4;
		line-clamp: 4;
		-webkit-box-orient: vertical;
		overflow: hidden;
	}
	.caption.dim {
		color: var(--muted);
		font-size: 14px;
	}
	.caption.bad {
		color: var(--bad);
		font-size: 14px;
	}
	.ask {
		width: 100%;
		max-width: 520px;
	}
	.ask.note {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		font-size: 14px;
		border: 1px solid var(--line);
		border-radius: 14px;
		padding: 12px 14px;
	}
	.controls {
		display: flex;
		justify-content: center;
		gap: 22px;
	}
	.ctl {
		width: 60px;
		height: 60px;
		border-radius: 50%;
		padding: 0;
		display: grid;
		place-items: center;
		background: var(--hover);
		color: var(--text);
		border: none;
	}
	.ctl.on {
		background: var(--text);
		color: var(--bg);
	}
	.ctl.end {
		background: color-mix(in srgb, var(--bad) 14%, var(--bg));
		color: var(--bad);
	}
</style>
