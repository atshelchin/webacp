<script lang="ts">
	// A voice conversation, inline: streams 16 kHz PCM through the computer's
	// Silero-VAD call engine when available (`_webacp/voice/*`), or falls back
	// to browser-side turn detection & SpeechRecognition. Supports Natural,
	// Wake-Word (great for external Bluetooth speakers), and Tap barge-in modes.
	import '../ui/controls.css';
	import { lang, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import PermissionCard from '../cards/PermissionCard.svelte';
	import { rise } from '../ui/motion.ts';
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
	// `phone`: the whole screen is the call (the conversation one tap away); otherwise a bar in place of the
	// message box.
	let { chat, phone = false }: { chat: Chat; phone?: boolean } = $props();
	let stage = $state(true);
	const full = $derived(phone && stage);
	/** How loud it is now (the person, or the computer's voice while it speaks), smoothed. */
	let out = $state(0);
	/** The sentence being read aloud now. */
	let saying = $state('');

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
	/** The permission the agent waits for, shown on the full screen (the conversation is behind it). */
	const asking = $derived(phone && stage ? chat.waitingPermissions[0] : undefined);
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
			// A phone stops the microphone when the page goes to the background or a phone call comes in.
			source.stream?.getAudioTracks()[0]?.addEventListener('ended', () => {
				if (mic === source) void restart();
			});
			void keepAwake();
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
		const voice = chat.speaking ? chat.speech.outputLevel() : 0;
		out = out * 0.6 + voice * 0.4;
		const sentence = chat.speaking ? chat.speech.saying() : '';
		if (sentence !== saying) saying = sentence;
		heard = chat.callHearing;
		frame = requestAnimationFrame(loopDevice);
	}

	function loopFallback() {
		const now = mic?.level() ?? 0;
		level = level * 0.6 + now * 0.4;
		const voice = chat.speaking ? 0.25 + 0.15 * Math.sin(performance.now() / 180) : 0;
		out = out * 0.6 + voice * 0.4;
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

	// ---- Keeping the call alive on phones ------------------------------------
	let awake: WakeLockSentinel | null = null;
	let restarting = false;

	/** The screen stays on while talking, as in a phone call (where the browser can). */
	async function keepAwake() {
		if (awake || document.visibilityState !== 'visible' || !('wakeLock' in navigator)) return;
		try {
			awake = await navigator.wakeLock.request('screen');
			awake.addEventListener('release', () => (awake = null));
		} catch {}
	}

	/** The microphone or the connection was lost: open it again and call again, the screen as it was. */
	async function restart() {
		if (restarting) return;
		restarting = true;
		try {
			releaseMic();
			if (hasDeviceCall) chat.callActive = false;
			phase = 'starting';
			await start();
		} finally {
			restarting = false;
		}
	}

	function onVisible() {
		if (document.visibilityState !== 'visible' || phase === 'error') return;
		void keepAwake();
		const track = mic?.stream?.getAudioTracks()[0];
		if (!restarting && mic && (!track || track.readyState === 'ended' || track.muted)) void restart();
	}

	// The connection dropped: the computer ended the call with it. Call again once the conversation is back
	// (its session taken up again), not before: a second session on the channel would be refused.
	// The computer ended the call by itself (`_webacp/voice/ended`: its agent exited, webacp restarted) while
	// this screen is still a call: call again (with a new session when the agent is gone). Three times in
	// half a minute, and it is an error the person sees, not a loop.
	let callLost = $state(false);
	let restarts: number[] = [];
	$effect(() => {
		if (chat.reconnecting || chat.status !== 'online') {
			if (hasDeviceCall || chat.callActive) callLost = true;
			return;
		}
		if (hasDeviceCall && !chat.callActive && !restarting && (phase === 'listening' || phase === 'muted')) callLost = true;
		if (callLost && chat.phase !== 'starting' && phase !== 'error' && !restarting) {
			callLost = false;
			const now = Date.now();
			restarts = [...restarts.filter((t) => now - t < 30_000), now];
			if (restarts.length > 3) {
				problem = t.callLost;
				phase = 'error';
				return releaseMic();
			}
			void restart();
		}
	});

	function releaseMic() {
		cancelAnimationFrame(frame);
		void awake?.release().catch(() => {});
		awake = null;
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

	// A question for the person while they only hear: say so with a sound, not only on the screen.
	let askedFor = '';
	$effect(() => {
		const id = asking ? String(asking.id) : needsChat ? 'card' : '';
		if (id && id !== askedFor) playEarcon('attention');
		askedFor = id;
	});

	// The agent is slow to answer (a coding agent can think for seconds): after a moment, a soft swell now and
	// then says it is working, until its voice or a question for the person comes.
	$effect(() => {
		if (mode !== 'thinking' || !chat.busy || permissionPending || needsChat) return;
		let timer = setTimeout(function swell() {
			playEarcon('thinking');
			timer = setTimeout(swell, 2800);
		}, 1600);
		return () => clearTimeout(timer);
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

	/** What the picture shows: who is talking, or what is going on. */
	const mode = $derived.by(() => {
		if (phase === 'error') return 'error';
		if (phase === 'starting') return 'starting';
		if (phase === 'muted') return 'muted';
		// Its voice lowered because someone may be talking over it: show them they are being heard.
		if (chat.callDucked) return 'hearing';
		if (chat.speaking) return 'speaking';
		if (heard) return 'hearing';
		if (chat.busy || needsChat || permissionPending) return 'thinking';
		return 'listening';
	});
	const status = $derived.by(() => {
		if (phase === 'error') return t.micUnavailable;
		if (phase === 'starting') return t.startingMic;
		if (phase === 'muted') return t.muted;
		if (permissionPending) return t.choosePerm;
		if (chat.callDucked) return t.duckedSpeech;
		if (chat.speaking) {
			if (bargeIn === 'wake') return t.speakingWake(firstWake);
			if (bargeIn === 'tap') return t.speakingTap;
			return t.speakingInterrupt;
		}
		if (heard) return t.hearingYou;
		if (chat.busy) return working || t.thinking;
		if (needsChat) return t.waitingInChat;
		if (bargeIn === 'wake') return t.listeningWake(firstWake);
		if (bargeIn === 'tap') return t.listeningTap;
		return t.listening;
	});
	/** The words: theirs as the computer hears them, or the reply being read. */
	const caption = $derived.by(() => {
		if (phase === 'error') return problem || chat.callError || '';
		if (phase === 'muted') return '';
		if (heard) return chat.callPartial;
		if (chat.callQueuedText) return t.queuedBanner(chat.callQueuedText);
		if (chat.callWokeText) return t.wokeBanner(firstWake);
		if (chat.speaking && saying) return saying;
		if (chat.speaking || chat.busy) {
			// This turn's reply only: not the one before it while the agent thinks.
			const last = chat.items.findLastIndex((i) => i.kind === 'user');
			const reply = chat.items.slice(last + 1).findLast((i) => i.kind === 'agent');
			const text = reply?.kind === 'agent' ? reply.text.replace(/[#*_`>|-]+/g, ' ').replace(/\s+/g, ' ').trim() : '';
			return text.length > 160 ? '…' + text.slice(-160) : text;
		}
		return problem || chat.callError || '';
	});
	const captionKind = $derived(heard ? 'you' : chat.speaking || chat.busy ? 'agent' : phase === 'error' || problem || chat.callError ? 'problem' : '');
	const orbLevel = $derived(Math.min(1, mode === 'speaking' ? out * 1.6 : mode === 'muted' ? 0 : level * 1.4));
	const modeLabel = $derived(bargeIn === 'wake' ? t.modeWake : bargeIn === 'tap' ? t.modeTap : t.modeNatural);
	const wakePresets = $derived([...new Set([primaryWake, defaultWake, '小智', 'Jarvis'])].filter(Boolean));
</script>

<svelte:window onkeydown={onWindowKey} />
<svelte:document onvisibilitychange={onVisible} />

{#snippet orb(size: 'big' | 'small')}
	<button
		class="orb {size}"
		data-mode={mode}
		style:--lv={orbLevel.toFixed(3)}
		onclick={tapMic}
		disabled={phase === 'error' || phase === 'starting'}
		aria-label={chat.speaking ? t.interrupt : chat.busy && !permissionPending ? t.interruptAgent : phase === 'muted' ? t.tapUnmute : t.sendNow}
	>
		<span class="halo" aria-hidden="true"></span>
		<span class="ring" aria-hidden="true"></span>
		<span class="core" aria-hidden="true">
			{#if phase === 'muted'}<Icon name="mic-off" size={size === 'big' ? 28 : 16} />{/if}
		</span>
	</button>
{/snippet}

{#snippet settings()}
	<button class="pop-scrim" aria-label={t.closeSettings} onclick={() => (settingsOpen = false)}></button>
	<div class="popover" class:sheet={phone} role="dialog" aria-modal="true" aria-label={t.voiceSettings}>
		{#if phone}<span class="grip" aria-hidden="true"></span>{/if}
		<div class="pop-head">
			<strong>{t.voiceSettings}</strong>
			<button type="button" class="pop-close demo-icon" onclick={() => (settingsOpen = false)} aria-label={t.closeSettings}><Icon name="x" size={16} /></button>
		</div>
		<section>
			<h4>{t.interruptHeading}</h4>
			<div class="choices" role="radiogroup" aria-label={t.interruptHeading}>
				{#each [['natural', t.modeNatural, t.modeNaturalHint], ['wake', t.modeWake, t.modeWakeHint], ['tap', t.modeTap, t.modeTapHint]] as [id, label, hint] (id)}
					<button type="button" role="radio" aria-checked={bargeIn === id} class:on={bargeIn === id} onclick={() => persistPrefs({ bargeIn: id as BargeInMode })}>
						<span class="dot" aria-hidden="true"></span>
						<span class="choice-text"><strong>{label}</strong><small>{hint}</small></span>
					</button>
				{/each}
			</div>
			{#if bargeIn === 'wake'}
				<label class="pop-field">
					<span>{t.wakeWordLabel}</span>
					<input type="text" value={wakeWord} oninput={(e) => persistPrefs({ wakeWord: e.currentTarget.value })} placeholder={t.wakeWordPlaceholder} />
				</label>
				<div class="preset-row">
					{#each wakePresets as preset (preset)}
						<button type="button" class="preset" class:on={wakeWord === preset} onclick={() => persistPrefs({ wakeWord: preset })}>{preset}</button>
					{/each}
				</div>
			{/if}
		</section>
		<section>
			<h4>{t.pauseLabel}</h4>
			<div class="seg" role="radiogroup" aria-label={t.pauseLabel}>
				<button type="button" role="radio" aria-checked={pause <= 1.1} class:on={pause <= 1.1} onclick={() => persistPrefs({ pause: 1.0 })}>{t.pauseFast}</button>
				<button type="button" role="radio" aria-checked={pause > 1.1 && pause < 1.9} class:on={pause > 1.1 && pause < 1.9} onclick={() => persistPrefs({ pause: 1.5 })}>{t.pauseBalanced}</button>
				<button type="button" role="radio" aria-checked={pause >= 1.9} class:on={pause >= 1.9} onclick={() => persistPrefs({ pause: 2.2 })}>{t.pausePatient}</button>
			</div>
			<p class="pop-hint">{t.pauseHint}</p>
		</section>
		<label class="pop-toggle">
			<span>{t.chimeLabel}</span>
			<input type="checkbox" role="switch" checked={chime} onchange={(e) => persistPrefs({ chime: e.currentTarget.checked })} />
		</label>
	</div>
{/snippet}

{#if full}
	<div class="stage" role="dialog" aria-modal="true" aria-label={t.voiceConversation}>
		<header class="st-top">
			<button class="st-icon" onclick={() => (stage = false)} aria-label={t.showChat}><Icon name="chevron-down" size={22} /></button>
			<span class="st-name demo-truncate">{chat.agentName || chat.agent?.name || ''}</span>
			<button class="st-icon" onclick={() => (settingsOpen = !settingsOpen)} aria-label={t.voiceSettings} aria-expanded={settingsOpen}><Icon name="settings" size={20} /></button>
		</header>
		{#if asking}
			<!-- The conversation is hidden behind this screen: its question is answered here. -->
			<div class="st-ask" in:rise>
				<p class="st-status" aria-live="assertive">{t.permHere}<small>{t.permSayHint}</small></p>
				<PermissionCard item={asking} agent={chat.agentName || chat.agent?.name || 'Agent'} away={!!chat.lost || chat.reconnecting} onanswer={(id) => chat.answer(asking, id)} />
			</div>
		{:else}
			<div class="st-center">{@render orb('big')}</div>
		{/if}
		<div class="st-words" class:gone={!!asking}>
			{#if !asking}<p class="st-status" aria-live="polite">{needsChat ? t.waitingInChat : status}</p>{/if}
			{#if needsChat && !asking}
				<button class="st-open" onclick={() => (stage = false)}>{t.showChat}</button>
			{:else if !asking}
				<p class="st-caption {captionKind}" aria-live="polite">{caption}</p>
			{/if}
		</div>
		<footer class="st-controls">
			<button class="ctl big" class:on={phase === 'muted'} onclick={toggleMute} aria-label={phase === 'muted' ? t.unmute : t.mute} aria-pressed={phase === 'muted'} disabled={phase === 'error' || phase === 'starting'}>
				<Icon name={phase === 'muted' ? 'mic-off' : 'mic'} size={24} />
			</button>
			<button class="end big" onclick={close} aria-label={t.endVoice}><Icon name="x" size={28} /></button>
			{#if chat.busy}
				<button class="ctl big" onclick={() => chat.cancel()} aria-label={t.stopAgent}><Icon name="stop" size={20} /></button>
			{:else}
				<button class="ctl big" onclick={() => (stage = false)} aria-label={t.showChat}><Icon name="list" size={22} /></button>
			{/if}
		</footer>
		{#if settingsOpen}{@render settings()}{/if}
	</div>
{:else}
	<div class="voice-wrap">
		{#if settingsOpen}{@render settings()}{/if}
		<div class="voice-bar" data-mode={mode}>
			{@render orb('small')}
			<div class="words">
				<span class="status demo-truncate" aria-live="polite">{status}</span>
				{#if caption}<span class="caption demo-truncate {captionKind}">{caption}</span>{/if}
			</div>
			<div class="actions">
				{#if !phone}<button class="ctl" class:on={phase === 'muted'} onclick={toggleMute} aria-label={phase === 'muted' ? t.unmute : t.mute} aria-pressed={phase === 'muted'} title="{phase === 'muted' ? t.unmute : t.mute} (M)" disabled={phase === 'error' || phase === 'starting'}><Icon name={phase === 'muted' ? 'mic-off' : 'mic'} size={18} /></button>{/if}
				{#if chat.busy}<button class="ctl" onclick={() => chat.cancel()} aria-label={t.stopAgent} title={t.stopAgent}><Icon name="stop" size={15} /></button>{/if}
				{#if phone}
					<button class="ctl" onclick={() => (stage = true)} aria-label={t.fullScreen}><Icon name="expand" size={17} /></button>
				{:else}
					<button class="ctl" onclick={() => (settingsOpen = !settingsOpen)} aria-label={t.voiceSettings} aria-expanded={settingsOpen} title="{t.voiceSettings} · {modeLabel}"><Icon name="settings" size={18} /></button>
				{/if}
				<button class="end" onclick={close} aria-label={t.endVoice} title="{t.endVoice} (Esc)"><Icon name="x" size={18} /></button>
			</div>
		</div>
	</div>
{/if}

<style>
	/* ---- the orb: one picture for every state, its size following the voice (--lv, 0–1) ---- */
	.orb {
		all: unset;
		position: relative;
		display: grid;
		place-items: center;
		cursor: pointer;
		flex: none;
		--size: 44px;
		width: var(--size);
		height: var(--size);
		-webkit-tap-highlight-color: transparent;
	}
	.orb.big {
		--size: min(56vw, 34vh, 240px);
	}
	.orb:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 6px;
		border-radius: 50%;
	}
	.orb:disabled {
		cursor: default;
	}
	.orb > span {
		position: absolute;
		inset: 0;
		border-radius: 50%;
		display: grid;
		place-items: center;
	}
	.core {
		background: radial-gradient(circle at 35% 30%, #6f93ff, var(--accent) 55%, #0026b3);
		color: #fff;
		transform: scale(calc(0.78 + var(--lv) * 0.22));
		transition: transform 90ms linear, background 300ms ease, filter 300ms ease;
		box-shadow: 0 10px 40px rgb(0 56 255 / 0.25);
	}
	.ring {
		border: 2px solid var(--accent);
		opacity: calc(0.15 + var(--lv) * 0.5);
		transform: scale(calc(0.86 + var(--lv) * 0.36));
		transition: transform 120ms linear, opacity 120ms linear;
	}
	.halo {
		background: radial-gradient(circle, rgb(79 123 255 / 0.28), transparent 70%);
		transform: scale(calc(1 + var(--lv) * 0.55));
		transition: transform 160ms linear;
	}
	.orb[data-mode='listening'] .core {
		animation: breathe 3.2s ease-in-out infinite;
	}
	.orb[data-mode='hearing'] .core {
		background: radial-gradient(circle at 35% 30%, #8aa8ff, #2a5bff 55%, #0030d6);
	}
	.orb[data-mode='thinking'] .core {
		background: conic-gradient(from 0deg, #0038ff, #6f93ff, #b9c9ff, #6f93ff, #0038ff);
		animation: spin 1.6s linear infinite;
		transform: scale(0.8);
	}
	.orb[data-mode='thinking'] .ring {
		animation: pulse 1.6s ease-in-out infinite;
	}
	.orb[data-mode='speaking'] .core {
		background: radial-gradient(circle at 35% 30%, #ffffff, #c9d6ff 30%, var(--accent) 75%);
	}
	.orb[data-mode='muted'] .core,
	.orb[data-mode='error'] .core,
	.orb[data-mode='starting'] .core {
		background: var(--panel);
		color: var(--muted);
		box-shadow: inset 0 0 0 1px var(--line);
		transform: scale(0.8);
	}
	.orb[data-mode='starting'] .core {
		animation: breathe 1.2s ease-in-out infinite;
	}
	.orb[data-mode='muted'] .ring,
	.orb[data-mode='error'] .ring,
	.orb[data-mode='muted'] .halo,
	.orb[data-mode='error'] .halo,
	.orb[data-mode='starting'] .halo {
		opacity: 0;
	}
	@keyframes breathe {
		50% {
			transform: scale(0.84);
		}
	}
	@keyframes spin {
		to {
			rotate: 360deg;
		}
	}
	@keyframes pulse {
		50% {
			transform: scale(1.06);
			opacity: 0.35;
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.orb .core,
		.orb .ring {
			animation: none !important;
		}
	}

	/* ---- the whole screen (phones) ---- */
	.stage {
		position: fixed;
		inset: 0;
		z-index: 60;
		display: grid;
		grid-template-rows: auto minmax(0, 1fr) auto auto;
		background: var(--bg);
		padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
		animation: rise 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	@keyframes rise {
		from {
			opacity: 0;
			transform: translateY(16px);
		}
	}
	.st-top {
		display: grid;
		grid-template-columns: 48px 1fr 48px;
		align-items: center;
		padding: 6px 8px;
	}
	.st-name {
		text-align: center;
		font-weight: 600;
		font-size: 16px;
	}
	.st-icon {
		all: unset;
		width: 48px;
		height: 48px;
		display: grid;
		place-items: center;
		border-radius: 50%;
		color: var(--muted);
		cursor: pointer;
		-webkit-tap-highlight-color: transparent;
	}
	.st-icon:active {
		background: var(--hover);
	}
	.st-center {
		display: grid;
		place-items: center;
		min-height: 0;
	}
	.st-ask {
		display: flex;
		flex-direction: column;
		/* Taller than the room (iPhone SE): it scrolls from its top, none of it cut off. */
		justify-content: safe center;
		gap: 12px;
		padding: 0 20px;
		min-height: 0;
		overflow-y: auto;
	}
	.st-ask .st-status {
		text-align: center;
		color: var(--text);
		font-weight: 600;
		font-size: 17px;
		margin: 0;
	}
	.st-ask .st-status small {
		display: block;
		margin-top: 4px;
		font-size: 14px;
		font-weight: 400;
		color: var(--muted);
	}
	.st-words.gone {
		min-height: 0;
	}
	/* The card's answers are what this screen is for now: one full-width row each, big enough for a thumb,
	   however long an answer's words (Claude Code's "Yes, and don't ask again for … commands"). */
	.stage .st-ask :global(.card .options) {
		flex-direction: column;
		align-items: stretch;
		gap: 8px;
	}
	.stage .st-ask :global(.card .options button) {
		width: 100%;
		min-height: 52px;
		height: auto;
		padding: 12px 18px;
		border-radius: 14px;
		font-size: 16px;
		line-height: 1.3;
		justify-content: center;
		text-align: center;
		white-space: normal;
		box-sizing: border-box;
	}
	.stage .st-ask :global(.card .options button.always) {
		border-style: solid;
		border-color: var(--line-strong);
	}
	.st-open {
		all: unset;
		cursor: pointer;
		display: inline-flex;
		align-items: center;
		min-height: 48px;
		padding: 0 22px;
		border-radius: 999px;
		background: var(--accent);
		color: #fff;
		font-size: 16px;
		font-weight: 500;
	}
	.st-open:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 3px;
	}
	.st-words {
		padding: 0 28px;
		min-height: 132px;
		text-align: center;
	}
	.st-status {
		margin: 0 0 10px;
		font-size: 15px;
		color: var(--muted);
	}
	.st-caption {
		margin: 0;
		font-size: 21px;
		line-height: 1.4;
		color: var(--text);
		display: -webkit-box;
		-webkit-line-clamp: 3;
		line-clamp: 3;
		-webkit-box-orient: vertical;
		overflow: hidden;
		overflow-wrap: anywhere;
	}
	.st-caption.agent {
		color: var(--muted);
		font-size: 18px;
	}
	.st-caption.problem {
		color: var(--bad);
		font-size: 15px;
	}
	.st-controls {
		display: flex;
		justify-content: center;
		align-items: center;
		gap: 28px;
		padding: 18px 0 max(20px, env(safe-area-inset-bottom));
	}
	.ctl,
	.end {
		all: unset;
		display: grid;
		place-items: center;
		width: 40px;
		height: 40px;
		border-radius: 50%;
		cursor: pointer;
		background: var(--panel);
		color: var(--text);
		transition: background 120ms ease, transform 80ms ease;
		-webkit-tap-highlight-color: transparent;
		flex: none;
	}
	@media (hover: hover) {
		.ctl:hover:not(:disabled) {
			background: var(--hover);
		}
	}
	.ctl:active,
	.end:active {
		transform: scale(0.94);
	}
	.ctl.on {
		background: var(--text);
		color: var(--bg);
	}
	.ctl:disabled {
		opacity: 0.4;
		cursor: default;
	}
	.end {
		background: var(--bad);
		color: #fff;
	}
	.end:hover {
		filter: brightness(1.08);
	}
	.ctl.big {
		width: 60px;
		height: 60px;
	}
	.end.big {
		width: 72px;
		height: 72px;
	}
	.ctl:focus-visible,
	.end:focus-visible,
	.st-icon:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 3px;
	}

	/* ---- the bar (in place of the message box) ---- */
	.voice-wrap {
		position: relative;
	}
	.voice-bar {
		display: flex;
		align-items: center;
		gap: 12px;
		padding: 10px 10px 10px 12px;
		border: 1px solid var(--line);
		border-radius: 18px;
		background: var(--card);
		box-shadow: var(--shadow);
		min-height: 64px;
		box-sizing: border-box;
	}
	.voice-bar[data-mode='hearing'] {
		border-color: var(--accent-line);
	}
	.words {
		flex: 1;
		min-width: 0;
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.status {
		font-size: 14px;
		font-weight: 500;
		color: var(--text);
	}
	.caption {
		font-size: 13px;
		color: var(--muted);
	}
	.caption.you {
		color: var(--text);
	}
	.caption.problem {
		color: var(--bad);
	}
	.actions {
		display: flex;
		align-items: center;
		gap: 6px;
		flex: none;
	}

	/* ---- settings: a popover over the bar, a sheet on phones ---- */
	.pop-scrim {
		all: unset;
		position: fixed;
		inset: 0;
		z-index: 70;
		background: rgb(0 0 0 / 0.18);
	}
	.popover {
		position: absolute;
		bottom: calc(100% + 10px);
		right: 0;
		z-index: 71;
		width: min(360px, calc(100vw - 24px));
		box-sizing: border-box;
		background: var(--card);
		border: 1px solid var(--line);
		border-radius: 16px;
		box-shadow: var(--shadow-lg);
		padding: 14px 16px 16px;
		display: flex;
		flex-direction: column;
		gap: 14px;
		max-height: 70vh;
		overflow-y: auto;
	}
	.popover.sheet {
		position: fixed;
		left: 0;
		right: 0;
		bottom: 0;
		width: 100%;
		border-radius: 20px 20px 0 0;
		border-bottom: none;
		padding: 8px 20px max(20px, env(safe-area-inset-bottom));
		max-height: 85vh;
		animation: sheet-up 220ms cubic-bezier(0.2, 0.8, 0.2, 1);
	}
	@keyframes sheet-up {
		from {
			transform: translateY(100%);
		}
	}
	.grip {
		align-self: center;
		width: 36px;
		height: 5px;
		border-radius: 3px;
		background: var(--line-strong);
		margin-bottom: 2px;
	}
	.pop-head {
		display: flex;
		align-items: center;
		justify-content: space-between;
		font-size: 16px;
	}
	.pop-close {
		width: 36px;
		height: 36px;
	}
	section h4 {
		margin: 0 0 8px;
		font-size: 12px;
		font-weight: 600;
		letter-spacing: 0.04em;
		text-transform: uppercase;
		color: var(--muted);
	}
	.choices {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.choices button {
		all: unset;
		display: flex;
		align-items: flex-start;
		gap: 12px;
		padding: 11px 12px;
		border: 1px solid var(--line);
		border-radius: 12px;
		cursor: pointer;
	}
	.choices button.on {
		border-color: var(--accent);
		background: var(--accent-soft);
	}
	.choices .dot {
		flex: none;
		width: 18px;
		height: 18px;
		margin-top: 1px;
		border-radius: 50%;
		border: 2px solid var(--line-strong);
		box-sizing: border-box;
	}
	.choices button.on .dot {
		border: 5px solid var(--accent);
	}
	.choice-text {
		display: flex;
		flex-direction: column;
		gap: 2px;
	}
	.choice-text strong {
		font-size: 15px;
		font-weight: 500;
	}
	.choice-text small {
		font-size: 13px;
		color: var(--muted);
	}
	.seg {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		background: var(--panel);
		border-radius: 10px;
		padding: 3px;
		gap: 3px;
	}
	.seg button {
		all: unset;
		text-align: center;
		padding: 9px 4px;
		border-radius: 8px;
		font-size: 14px;
		color: var(--muted);
		cursor: pointer;
	}
	.seg button.on {
		background: var(--card);
		color: var(--text);
		font-weight: 500;
		box-shadow: var(--shadow);
	}
	.pop-hint {
		margin: 8px 0 0;
		font-size: 13px;
		color: var(--muted);
	}
	.pop-field {
		display: flex;
		flex-direction: column;
		gap: 6px;
		margin-top: 10px;
		font-size: 13px;
		color: var(--muted);
	}
	.preset-row {
		display: flex;
		flex-wrap: wrap;
		gap: 6px;
		margin-top: 8px;
	}
	.preset {
		all: unset;
		padding: 6px 12px;
		border-radius: 999px;
		border: 1px solid var(--line);
		font-size: 13px;
		cursor: pointer;
	}
	.preset.on {
		border-color: var(--accent);
		color: var(--accent);
	}
	.pop-toggle {
		display: flex;
		align-items: center;
		justify-content: space-between;
		font-size: 15px;
		padding-top: 2px;
	}
	.pop-toggle input {
		width: 20px;
		height: 20px;
		accent-color: var(--accent);
	}
	.choices button:focus-visible,
	.seg button:focus-visible,
	.preset:focus-visible {
		outline: 2px solid var(--accent);
		outline-offset: 2px;
	}
</style>
