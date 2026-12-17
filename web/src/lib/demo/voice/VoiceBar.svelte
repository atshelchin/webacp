<script lang="ts">
	// A voice conversation, inline: streams 16 kHz PCM through the computer's
	// Silero-VAD call engine when available (`_webacp/voice/*`), or falls back
	// to browser-side turn detection & SpeechRecognition. Supports Natural,
	// Wake-Word (great for external Bluetooth speakers), and Tap barge-in modes.
	import '../ui/controls.css';
	import { lang, ui } from '#lib/i18n.ts';
	import LoadingDots from '../ui/LoadingDots.svelte';
	import Icon from '../ui/Icon.svelte';
	import { message, type Chat } from '../chat/chat.svelte.ts';
	import {
		Mic,
		PcmStreamer,
		Recorder,
		Turns,
		matchWakeWord,
		playEarcon,
		saveVoiceCallPrefs,
		voiceCallPrefs,
		type BargeInMode
	} from './voice.ts';
	let { chat }: { chat: Chat } = $props();

	type Phase = 'starting' | 'listening' | 'sending' | 'waiting' | 'muted' | 'error';
	let phase = $state<Phase>('starting');
	let level = $state(0);
	let problem = $state('');
	let mic: Mic | null = null;
	let recorder: Recorder | null = null;
	let streamer: PcmStreamer | null = null;
	let turns = new Turns();
	let heard = $state(false);
	let settingsOpen = $state(false);
	let frame = 0;
	let sustainedVoiceFrames = 0;

	const defaultWake = $derived(chat.agentName || chat.agent?.name || 'Antigravity');
	const primaryWake = $derived.by(() => {
		const first = defaultWake.split(/[\s-]+/)[0] ?? '';
		const generic = new Set(['code', 'cli', 'agent', 'assistant', 'bot', 'ai', 'app']);
		return first && first.length < defaultWake.length && [...first].length >= 4 && !generic.has(first.toLowerCase())
			? first
			: defaultWake;
	});
	const initialPrefs = voiceCallPrefs();
	let bargeIn = $state<BargeInMode>(initialPrefs.bargeIn);
	let wakeWord = $state<string>(initialPrefs.wakeWord);
	let pause = $state<number>(initialPrefs.pause);
	let chime = $state<boolean>(initialPrefs.chime);

	// Browser SpeechRecognition fallback for wake-word interruption when computer lacks streaming call.
	let wakeRec: any = null;
	let lastWakeTrigger = 0;

	const t = $derived(ui($lang).voiceBar);
	const hasDeviceCall = $derived(!!chat.speech?.hasDeviceCall);
	const activeWake = $derived(wakeWord.trim() || defaultWake);
	const firstWake = $derived(activeWake.split(/[,|，/]/)[0]?.trim() || defaultWake);
	const permissionPending = $derived(chat.waitingPermissions.length > 0);
	const needsChat = $derived(chat.waitingCards.some((i) => i.kind !== 'permission' && i.rpcId !== undefined));
	const working = $derived.by(() => {
		const tool = chat.items.findLast((i) => i.kind === 'tool');
		if (tool?.kind !== 'tool' || tool.status === 'completed' || tool.status === 'failed') return '';
		const kinds = t.workingKinds;
		return kinds[(tool.toolKind ?? '') as keyof typeof kinds] ?? kinds.fallback;
	});

	function persistPrefs(next: Partial<{ bargeIn: BargeInMode; wakeWord: string; pause: number; chime: boolean }>) {
		if (next.bargeIn !== undefined) bargeIn = next.bargeIn;
		if (next.wakeWord !== undefined) wakeWord = next.wakeWord;
		if (next.pause !== undefined) pause = next.pause;
		if (next.chime !== undefined) chime = next.chime;
		saveVoiceCallPrefs({ bargeIn, wakeWord: activeWake, pause, chime }, defaultWake);
		if (hasDeviceCall && chat.callActive) {
			void chat.speech.updateDeviceCall({ pause, bargeIn, wakeWord: activeWake });
		}
		if (!hasDeviceCall) syncBrowserWakeRecognizer();
	}

	async function start() {
		const source = new Mic();
		mic = source;
		try {
			if (!(await source.open()) || mic !== source) return;
			if (hasDeviceCall) {
				await chat.speech.startDeviceCall({ pause, bargeIn, wakeWord: activeWake });
				if (mic !== source) return;
				const pcm = new PcmStreamer();
				streamer = pcm;
				await pcm.start(source.stream!, (data) => chat.speech.sendCallAudio(data));
				if (mic !== source) return void pcm.close();
				phase = 'listening';
				loopDevice();
			} else {
				listen();
				loopFallback();
			}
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
		turns = new Turns(0.08, Math.round(pause * 1000));
		heard = false;
		phase = 'listening';
		syncBrowserWakeRecognizer();
	}

	async function send() {
		if (!recorder || !mic?.stream) return;
		const current = recorder;
		listen();
		try {
			const owner = chat;
			const source = mic;
			const recording = await current.finish();
			if (mic !== source || chat !== owner) return URL.revokeObjectURL(recording.url);
			problem = '';
			playEarcon('send');
			owner.send('', [], recording);
		} catch (error) {
			problem = message(error);
		}
	}

	function loopDevice() {
		const now = mic?.level() ?? 0;
		level = level * 0.55 + now * 0.45;
		heard = chat.callHearing;
		frame = requestAnimationFrame(loopDevice);
	}

	function loopFallback() {
		const now = mic?.level() ?? 0;
		level = level * 0.6 + now * 0.4;
		if (phase !== 'muted' && chat.speaking && bargeIn === 'natural') {
			// Require ~200 ms (12 frames) sustained voice above threshold so clicks/knocks never cut off speech.
			if (now > 0.16) {
				sustainedVoiceFrames++;
				if (sustainedVoiceFrames >= 12) {
					sustainedVoiceFrames = 0;
					chat.speech.stopReply();
				}
			} else {
				sustainedVoiceFrames = Math.max(0, sustainedVoiceFrames - 1);
			}
		} else {
			sustainedVoiceFrames = 0;
		}
		if (recorder) {
			if (turns.feed(now)) send();
			heard = turns.heard;
			if (recorder.seconds > 120) send();
		}
		frame = requestAnimationFrame(loopFallback);
	}

	function syncBrowserWakeRecognizer() {
		if (hasDeviceCall) return stopBrowserWakeRecognizer();
		const SR = (globalThis as any).SpeechRecognition || (globalThis as any).webkitSpeechRecognition;
		const shouldRun = !!SR && bargeIn === 'wake' && phase !== 'muted' && phase !== 'error' && phase !== 'starting';
		if (!shouldRun) return stopBrowserWakeRecognizer();
		if (wakeRec) return;
		try {
			const rec = new SR();
			rec.continuous = true;
			rec.interimResults = true;
			rec.lang = $lang === 'zh' ? 'zh-CN' : navigator.language || 'en-US';
			rec.onresult = (ev: any) => {
				if (phase === 'muted' || (!chat.speaking && !chat.busy)) return;
				for (let i = ev.resultIndex; i < ev.results.length; i++) {
					const res = ev.results[i];
					const transcript = res[0]?.transcript ?? '';
					const remainder = matchWakeWord(transcript, activeWake);
					if (remainder === null) continue;
					const now = Date.now();
					if (now - lastWakeTrigger < 900 && !res.isFinal) continue;
					lastWakeTrigger = now;
					playEarcon('wake');
					chat.speech.stopReply();
					if (chat.busy && !permissionPending) chat.cancel();
					if (res.isFinal && remainder) {
						recorder?.cancel();
						listen();
						chat.send(remainder);
					}
					break;
				}
			};
			rec.onend = () => {
				if (wakeRec === rec && phase !== 'muted' && bargeIn === 'wake') {
					try { rec.start(); } catch {}
				}
			};
			rec.start();
			wakeRec = rec;
		} catch {
			wakeRec = null;
		}
	}

	function stopBrowserWakeRecognizer() {
		const rec = wakeRec;
		wakeRec = null;
		if (!rec) return;
		rec.onend = null;
		try { rec.stop(); } catch {}
	}

	function tapMic() {
		if (hasDeviceCall) {
			if (phase === 'muted') {
				phase = 'listening';
				void chat.speech.muteDeviceCall(false);
				return;
			}
			void chat.speech.tapDeviceCall();
			return;
		}
		if (phase === 'muted') {
			listen();
		} else if (chat.speaking) {
			chat.speech.stopReply();
		} else if (chat.busy && !permissionPending) {
			chat.cancel();
		} else if (recorder && heard) {
			send();
		}
	}

	function toggleMute() {
		if (hasDeviceCall) {
			const nextMuted = phase !== 'muted';
			phase = nextMuted ? 'muted' : 'listening';
			heard = false;
			void chat.speech.muteDeviceCall(nextMuted);
			return;
		}
		if (phase === 'muted') return listen();
		recorder?.cancel();
		recorder = null;
		phase = 'muted';
		stopBrowserWakeRecognizer();
	}

	function releaseMic() {
		cancelAnimationFrame(frame);
		stopBrowserWakeRecognizer();
		streamer?.close();
		streamer = null;
		recorder?.cancel();
		recorder = null;
		mic?.close();
		mic = null;
	}

	$effect(() => {
		chat.voiceMuted = phase === 'muted';
	});

	function close() {
		releaseMic();
		chat.voiceMuted = false;
		if (hasDeviceCall) void chat.speech.endDeviceCall();
		chat.setVoiceMode(false);
	}

	function isGuardedTarget(node: unknown): boolean {
		if (!(node instanceof Element)) return false;
		if (
			node instanceof HTMLInputElement ||
			node instanceof HTMLTextAreaElement ||
			node instanceof HTMLSelectElement ||
			(node instanceof HTMLElement && node.isContentEditable)
		) {
			return true;
		}
		return !!node.closest(
			'[contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"], button, a[href], summary, details, [role="button"], [role="slider"], [role="menuitem"], [role="option"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], .terminal, .xterm, .doc-pane, .turn-pop, .popover, .composer, .sheet, .picker, form'
		);
	}

	function focusInGuardedArea(event: KeyboardEvent): boolean {
		const path = typeof event.composedPath === 'function' ? event.composedPath() : [event.target];
		for (const item of path) {
			if (isGuardedTarget(item)) return true;
		}
		const active = document.activeElement;
		if (isGuardedTarget(active)) return true;
		const shadowActive = (active as HTMLElement | null)?.shadowRoot?.activeElement;
		return isGuardedTarget(shadowActive);
	}

	function onWindowKey(event: KeyboardEvent) {
		if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
		const hasModal = !!document.querySelector('[aria-modal="true"], dialog[open]');
		if (hasModal) {
			if (event.key === 'Escape' && settingsOpen && !event.ctrlKey && !event.metaKey && !event.altKey) {
				event.preventDefault();
				settingsOpen = false;
			}
			return;
		}
		if (focusInGuardedArea(event)) {
			if (event.key === 'Escape' && settingsOpen && !event.ctrlKey && !event.metaKey && !event.altKey) {
				event.preventDefault();
				settingsOpen = false;
			}
			return;
		}
		if (event.key === 'Escape' && !event.ctrlKey && !event.metaKey && !event.altKey) {
			event.preventDefault();
			if (settingsOpen) settingsOpen = false;
			else close();
		} else if (
			event.code === 'Space' &&
			!event.repeat &&
			!event.ctrlKey &&
			!event.metaKey &&
			!event.altKey &&
			!event.shiftKey &&
			phase !== 'error' &&
			phase !== 'starting'
		) {
			event.preventDefault();
			tapMic();
		} else if (
			(event.key === 'm' || event.key === 'M') &&
			!event.ctrlKey &&
			!event.metaKey &&
			!event.altKey &&
			phase !== 'error' &&
			phase !== 'starting'
		) {
			event.preventDefault();
			toggleMute();
		}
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
		if (chat.callDucked) return t.duckedSpeech;
		if (chat.speaking) {
			if (bargeIn === 'wake') return t.speakingWake(firstWake);
			if (bargeIn === 'tap') return t.speakingTap;
			return t.speakingInterrupt;
		}
		if (chat.busy && !permissionPending) return working || t.thinking;
		if (needsChat) return t.waitingInChat;
		if (heard) return hasDeviceCall ? t.listening : t.listeningSend;
		if (bargeIn === 'wake') return t.listeningWake(firstWake);
		if (bargeIn === 'tap') return t.listeningTap;
		return t.listening;
	});

	const modeBadge = $derived(bargeIn === 'wake' ? `${t.modeWake}: ${firstWake}` : bargeIn === 'tap' ? t.modeTap : t.modeNatural);
	const displayProblem = $derived(problem || chat.callError || '');
	const METER_WEIGHTS = [0.35, 0.55, 0.78, 0.95, 1.0, 0.85, 0.95, 0.75, 0.9, 0.65, 0.48, 0.32];
	const bars = $derived(
		METER_WEIGHTS.map((w, idx) => {
			const base = chat.speaking && !chat.callDucked ? 0.35 + ((idx % 3) * 0.12) : 0.22;
			const amp = phase === 'muted' ? 0.16 : Math.min(1, base + Math.min(level, 1) * 0.78 * w);
			return amp;
		})
	);
	const wakePresets = $derived([...new Set([primaryWake, defaultWake, '小智', 'Jarvis'])].filter(Boolean));
</script>

<svelte:window onkeydown={onWindowKey} />

<div class="voice-wrap">
	{#if settingsOpen}
		<button class="pop-scrim" aria-label={t.voiceSettings} onclick={() => (settingsOpen = false)}></button>
		<div class="popover" role="dialog" aria-modal="true" aria-label={t.voiceSettings}>
			<div class="pop-head">
				<strong>{t.voiceSettings}</strong>
				<button type="button" class="pop-close demo-icon" onclick={() => (settingsOpen = false)} aria-label="Close"><Icon name="x" size={14} /></button>
			</div>
			<div class="seg" role="radiogroup" aria-label={t.voiceSettings}>
				<button type="button" class:on={bargeIn === 'natural'} onclick={() => persistPrefs({ bargeIn: 'natural' })}>{t.modeNatural}</button>
				<button type="button" class:on={bargeIn === 'wake'} onclick={() => persistPrefs({ bargeIn: 'wake' })}>{t.modeWake}</button>
				<button type="button" class:on={bargeIn === 'tap'} onclick={() => persistPrefs({ bargeIn: 'tap' })}>{t.modeTap}</button>
			</div>
			<p class="pop-hint">
				{bargeIn === 'wake' ? t.modeWakeHint : bargeIn === 'tap' ? t.modeTapHint : t.modeNaturalHint}
			</p>
			{#if bargeIn === 'wake'}
				<label class="pop-field">
					<span>{t.wakeWordLabel}</span>
					<input
						type="text"
						value={wakeWord}
						oninput={(e) => persistPrefs({ wakeWord: e.currentTarget.value })}
						placeholder={t.wakeWordPlaceholder}
					/>
				</label>
				<div class="preset-row">
					{#each wakePresets as preset (preset)}
						<button type="button" class="preset" class:on={wakeWord === preset} onclick={() => persistPrefs({ wakeWord: preset })}>{preset}</button>
					{/each}
				</div>
			{/if}
			<div class="pop-row">
				<span>{t.pauseLabel}</span>
				<div class="seg small">
					<button type="button" class:on={pause <= 1.1} onclick={() => persistPrefs({ pause: 1.0 })}>{t.pauseFast}</button>
					<button type="button" class:on={pause > 1.1 && pause < 1.9} onclick={() => persistPrefs({ pause: 1.5 })}>{t.pauseBalanced}</button>
					<button type="button" class:on={pause >= 1.9} onclick={() => persistPrefs({ pause: 2.2 })}>{t.pausePatient}</button>
				</div>
			</div>
			<label class="pop-toggle">
				<input type="checkbox" checked={chime} onchange={(e) => persistPrefs({ chime: e.currentTarget.checked })} />
				<span>{t.chimeLabel}</span>
			</label>
		</div>
	{/if}

	{#if permissionPending}
		<div class="permission" role="status">
			<Icon name="shield" size={16} />
			{t.choosePerm}
		</div>
	{/if}
	<div class="voice-bar" class:speaking={chat.speaking} class:heard={heard && phase !== 'muted'} class:ducked={chat.callDucked}>
		<button class="mic {phase} demo-round" class:heard onclick={tapMic} aria-label={chat.speaking ? t.interrupt : chat.busy && !permissionPending ? t.interruptAgent : t.sendNow} disabled={phase === 'error' || phase === 'starting'}>
			<Icon name={phase === 'muted' ? 'mic-off' : 'mic'} size={20} />
		</button>
		<div class="state">
			{#if (phase === 'listening' || chat.speaking) && phase !== 'muted'}
				<span class="meter" class:speaking={chat.speaking} class:heard={heard} aria-hidden="true">
					{#each bars as h, i (i)}<i style:transform="scaleY({h})"></i>{/each}
				</span>
			{:else}
				<LoadingDots fixed />
			{/if}
			<div class="status-col">
				<span class="status demo-truncate" aria-live="polite">{status}</span>
				{#if chat.callQueuedText}
					<span class="sub-chip demo-truncate">{t.queuedBanner(chat.callQueuedText)}</span>
				{:else if chat.callWokeText}
					<span class="sub-chip woke demo-truncate">{t.wokeBanner(firstWake)}</span>
				{:else if displayProblem}
					<span class="problem demo-truncate">{displayProblem}</span>
				{/if}
			</div>
		</div>
		<div class="actions">
			<button type="button" class="mode-pill" class:wake={bargeIn === 'wake'} onclick={() => (settingsOpen = !settingsOpen)} aria-expanded={settingsOpen} title={t.voiceSettings}>
				<span>{modeBadge}</span>
				<Icon name="chevron-down" size={13} />
			</button>
			<button class="ctl demo-round" onclick={toggleMute} aria-label={phase === 'muted' ? t.unmute : t.mute} title="{phase === 'muted' ? t.unmute : t.mute} (M)" disabled={phase === 'error' || phase === 'starting'}><Icon name={phase === 'muted' ? 'mic-off' : 'mic'} size={18} /></button>
			{#if chat.busy}<button class="ctl demo-round" onclick={() => chat.cancel()} aria-label={t.stopAgent}><Icon name="stop" size={16} /></button>{/if}
			<button class="end demo-round" onclick={close} aria-label={t.endVoice} title="{t.endVoice} (Esc)"><Icon name="x" size={18} /></button>
		</div>
	</div>
</div>

<style>
	.voice-wrap {
		position: relative;
	}
	.pop-scrim {
		all: unset;
		position: fixed;
		inset: 0;
		z-index: 19;
	}
	.popover {
		position: absolute;
		right: 0;
		bottom: calc(100% + 10px);
		width: min(360px, 92vw);
		z-index: 20;
		background: var(--card);
		border: 1px solid var(--line);
		border-radius: 12px;
		box-shadow: var(--shadow-lg);
		padding: 14px;
		display: grid;
		gap: 10px;
	}
	.pop-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		font-size: 13.5px;
	}
	.pop-close {
		width: 26px;
		height: 26px;
	}
	.seg {
		display: grid;
		grid-auto-flow: column;
		grid-auto-columns: 1fr;
		gap: 3px;
		padding: 3px;
		border-radius: 8px;
		background: var(--panel);
		border: 1px solid var(--line);
	}
	.seg button {
		all: unset;
		cursor: pointer;
		text-align: center;
		font-size: 12px;
		font-weight: 500;
		padding: 6px 4px;
		border-radius: 6px;
		color: var(--muted);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.seg button.on {
		background: var(--card);
		color: var(--text);
		font-weight: 600;
		box-shadow: 0 1px 2px rgb(0 0 0 / 0.08);
	}
	.seg.small button {
		padding: 4px 6px;
		font-size: 11.5px;
	}
	.pop-hint {
		margin: 0;
		font-size: 12px;
		line-height: 1.45;
		color: var(--muted);
	}
	.pop-field {
		display: grid;
		gap: 5px;
		font-size: 12px;
		color: var(--muted);
	}
	.pop-field input {
		font-size: 13px;
		padding: 6px 9px;
	}
	.preset-row {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
	}
	.preset {
		all: unset;
		cursor: pointer;
		font-size: 11.5px;
		padding: 3px 9px;
		border-radius: 999px;
		border: 1px solid var(--line);
		background: var(--panel);
		color: var(--muted);
	}
	.preset:hover {
		background: var(--hover);
		color: var(--text);
	}
	.preset.on {
		border-color: var(--accent-line);
		background: var(--accent-soft);
		color: var(--accent);
	}
	.pop-row {
		display: grid;
		gap: 6px;
		font-size: 12px;
		color: var(--muted);
	}
	.pop-toggle {
		display: flex;
		align-items: center;
		gap: 8px;
		font-size: 12.5px;
		color: var(--text);
		cursor: pointer;
	}
	.pop-toggle input {
		width: 15px;
		height: 15px;
		padding: 0;
		margin: 0;
		accent-color: var(--accent);
	}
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
		border-radius: 14px;
		background: var(--card);
		box-shadow: var(--shadow);
		transition: border-color 150ms ease, box-shadow 150ms ease;
	}
	.voice-bar.heard {
		border-color: color-mix(in srgb, var(--ok) 55%, var(--line));
	}
	.voice-bar.speaking {
		border-color: var(--accent-line);
	}
	.mic {
		flex: none;
		width: 44px;
		height: 44px;
		background: var(--accent);
		color: #fff;
		transition: background 0.15s, transform 0.15s;
	}
	.mic:hover:not(:disabled) {
		background: var(--accent-hover);
	}
	.mic.listening.heard {
		background: var(--ok);
		box-shadow: 0 0 0 4px color-mix(in srgb, var(--ok) 20%, transparent);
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
	.status-col {
		display: grid;
		gap: 1px;
		min-width: 0;
	}
	.status {
		font-size: 13.5px;
		font-weight: 550;
	}
	.sub-chip {
		font-size: 11.5px;
		color: var(--muted);
	}
	.sub-chip.woke {
		color: var(--ok);
	}
	.problem {
		color: var(--bad);
		font-size: 12.5px;
	}
	.meter {
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 2.5px;
		height: 22px;
	}
	.meter i {
		width: 2.5px;
		height: 20px;
		border-radius: 2px;
		background: var(--muted);
		opacity: 0.55;
		transform-origin: center;
		transition: transform 0.08s linear, background-color 0.15s ease;
	}
	.meter.speaking i {
		background: var(--accent);
		opacity: 0.9;
	}
	.meter.heard i {
		background: var(--ok);
		opacity: 1;
	}
	.actions {
		flex: none;
		display: flex;
		align-items: center;
		gap: 6px;
	}
	.mode-pill {
		all: unset;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		gap: 4px;
		height: 30px;
		padding: 0 9px;
		border-radius: 6px;
		border: 1px solid var(--line);
		background: var(--panel);
		color: var(--muted);
		font-size: 12px;
		font-weight: 500;
		max-width: 150px;
		white-space: nowrap;
	}
	.mode-pill span {
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.mode-pill:hover {
		background: var(--hover);
		color: var(--text);
	}
	.mode-pill.wake {
		border-color: var(--accent-line);
		background: var(--accent-soft);
		color: var(--accent);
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
		.voice-bar {
			flex-wrap: wrap;
			gap: 8px;
		}
		.mode-pill {
			max-width: 120px;
		}
		.status {
			white-space: normal;
			display: -webkit-box;
			-webkit-line-clamp: 2;
			line-clamp: 2;
			-webkit-box-orient: vertical;
		}
	}
</style>
