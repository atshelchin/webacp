<script lang="ts">
	// A voice conversation, inline: the chat stays in view (its widgets, charts
	// and tool rows), and this bar at the bottom listens, sends what was said,
	// reads the reply aloud as it streams, then listens again. Tap the mic to
	// send early or to interrupt the voice. The words live in the chat; this
	// bar only says where things stand. The person answers permission
	// requests, forms and device requests in the chat.
	import '../ui/controls.css';
	import { lang, ui } from '#lib/i18n.ts';
	import LoadingDots from '../ui/LoadingDots.svelte';
	import Icon from '../ui/Icon.svelte';
	import { message, type Chat } from '../chat/chat.svelte.ts';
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

	const t = $derived(ui($lang).voiceBar);
	const permissionPending = $derived(chat.waitingPermissions.length > 0);
	// A form, a device request or a widget answer the person must give in the chat.
	const needsChat = $derived(chat.waitingCards.some((i) => i.kind !== 'permission' && i.rpcId !== undefined));
	// What the agent is doing, as a kind of work, never its command or files.
	const working = $derived.by(() => {
		const tool = chat.items.findLast((i) => i.kind === 'tool');
		if (tool?.kind !== 'tool' || tool.status === 'completed' || tool.status === 'failed') return '';
		const kinds = t.workingKinds;
		return kinds[(tool.toolKind ?? '') as keyof typeof kinds] ?? kinds.fallback;
	});

	async function start() {
		const source = new Mic();
		mic = source;
		try {
			if (!(await source.open()) || mic !== source) return;
			listen();
			loop();
		} catch (error) {
			if (mic !== source) return;
			releaseMic();
			problem = message(error);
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
		if (!recorder || !mic?.stream) return;
		const current = recorder;
		// Keep listening right away: the person can go on, or talk over the reply.
		listen();
		try {
			const owner = chat;
			const source = mic;
			const recording = await current.finish();
			if (mic !== source || chat !== owner) return URL.revokeObjectURL(recording.url);
			problem = '';
			owner.send('', [], recording);
		} catch (error) {
			problem = message(error);
		}
	}

	function loop() {
		const now = mic?.level() ?? 0;
		level = level * 0.6 + now * 0.4;
		// Talking over the agent's voice stops it; the person keeps the floor. Not while muted: noise in the room
		// must not cut the voice off when the person has said they are not talking.
		if (chat.speaking && now > 0.12 && phase !== 'muted') chat.speech.stopReply();
		if (recorder) {
			if (turns.feed(now)) send();
			heard = turns.heard;
			if (recorder.seconds > 120) send();
		}
		frame = requestAnimationFrame(loop);
	}

	function tapMic() {
		if (phase === 'muted') {
			listen();
		} else if (chat.speaking) {
			chat.speech.stopReply();
		} else if (chat.busy && !permissionPending) {
			// Stop the agent, keep listening.
			chat.cancel();
		} else if (recorder && heard) {
			send();
		}
	}

	function toggleMute() {
		if (phase === 'muted') return listen();
		recorder?.cancel();
		recorder = null;
		phase = 'muted';
	}

	function releaseMic() {
		cancelAnimationFrame(frame);
		recorder?.cancel();
		recorder = null;
		mic?.close();
		mic = null;
	}

	function close() {
		releaseMic();
		chat.setVoiceMode(false);
	}

	$effect(() => {
		void chat;
		void start();
		return releaseMic;
	});

	const status = $derived.by(() => {
		if (phase === 'error') return t.micUnavailable;
		if (phase === 'starting') return t.startingMic;
		if (phase === 'muted') return t.muted;
		if (chat.speaking) return t.speakingInterrupt;
		if (chat.busy && !permissionPending) return working || t.thinking;
		if (needsChat) return t.waitingInChat;
		return heard ? t.listeningSend : t.listening;
	});
	const bars = $derived([0.5, 1, 0.7].map((f) => 0.3 + Math.min(level, 1) * 0.7 * f));
</script>

{#if permissionPending}
	<div class="permission" role="status">
		<Icon name="shield" size={16} />
		{t.choosePerm}
	</div>
{/if}
<div class="voice-bar" class:speaking={chat.speaking} class:waiting={phase === 'waiting'}>
	<button class="mic {phase} demo-round" class:heard onclick={tapMic} aria-label={chat.speaking ? t.interrupt : chat.busy && !permissionPending ? t.interruptAgent : t.sendNow} disabled={phase === 'error' || phase === 'starting'}>
		<Icon name={phase === 'muted' ? 'mic-off' : 'mic'} size={20} />
	</button>
	<div class="state">
		{#if phase === 'listening' && !chat.speaking}
			<span class="meter" aria-hidden="true">{#each bars as h, i (i)}<i style:transform="scaleY({h})"></i>{/each}</span>
		{:else}
			<LoadingDots fixed />
		{/if}
		<span class="status demo-truncate" aria-live="polite">{status}</span>
		{#if problem}<span class="problem demo-truncate">{problem}</span>{/if}
	</div>
	<div class="actions">
		<button class="ctl demo-round" onclick={toggleMute} aria-label={phase === 'muted' ? t.unmute : t.mute} disabled={phase === 'error' || phase === 'starting'}><Icon name={phase === 'muted' ? 'mic-off' : 'mic'} size={18} /></button>
		{#if chat.busy}<button class="ctl demo-round" onclick={() => (chat.cancel())} aria-label={t.stopAgent}><Icon name="stop" size={16} /></button>{/if}
		<button class="end demo-round" onclick={close} aria-label={t.endVoice}><Icon name="x" size={18} /></button>
	</div>
</div>

<style>
	.permission {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px;
		margin-bottom: 6px;
		border-radius: 12px;
		background: var(--accent-soft);
		color: var(--text);
		font-size: 14px;
	}
	.voice-bar {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 10px 12px;
		border: 1px solid var(--line);
		border-radius: 16px;
		background: var(--card);
		box-shadow: var(--shadow);
	}
	.mic {
		flex: none;
		width: 46px;
		height: 46px;
		background: var(--accent);
		color: #fff;
		transition: background 0.15s;
	}
	.mic:hover:not(:disabled) {
		background: var(--accent-hover);
	}
	.mic.listening.heard {
		background: var(--ok);
	}
	.mic.muted,
	.mic.error {
		background: var(--hover);
		color: var(--muted);
	}
	.state {
		flex: 1;
		min-width: 0;
		display: flex;
		align-items: center;
		gap: 10px;
		overflow: hidden;
	}
	.status {
		font-size: 14px;
		font-weight: 550;
	}
	.problem {
		color: var(--bad);
		font-size: 13px;
	}
	.meter {
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 3px;
		height: 20px;
	}
	.meter i {
		width: 3px;
		height: 20px;
		border-radius: 2px;
		background: var(--accent);
		transform-origin: center;
		transition: transform 0.08s linear;
	}
	.actions {
		flex: none;
		display: flex;
		gap: 8px;
	}
	.ctl,
	.end {
		background: var(--hover);
		color: var(--text);
	}
	.ctl:hover:not(:disabled) {
		background: var(--line);
	}
	.end {
		background: color-mix(in srgb, var(--bad) 14%, var(--bg));
		color: var(--bad);
	}
	.end:hover:not(:disabled) {
		background: color-mix(in srgb, var(--bad) 22%, var(--bg));
	}
	@media (max-width: 640px) {
		.status {
			white-space: normal;
			display: -webkit-box;
			-webkit-line-clamp: 2;
			line-clamp: 2;
			-webkit-box-orient: vertical;
		}
	}
</style>
