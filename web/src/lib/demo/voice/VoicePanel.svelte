<script lang="ts">
	// Voice settings (webacp DESIGN.md §18): speech runs on the computer, never in this browser. Each language the
	// computer can speak: its voice (kept in this browser, sent with every reading), a sample to listen to, and for a
	// language not installed yet its download, which the computer makes once.
	import '../ui/controls.css';
	import '../settings/settings.css';
	import { lang as uiLang, ui } from '#lib/i18n.ts';
	import Icon from '../ui/Icon.svelte';
	import { message, type Chat, type SpeechInfo } from '../chat/chat.svelte.ts';
	import { saveVoiceCallPrefs, setVoicePref, voiceCallPrefs, voicePrefs, type BargeInMode } from './voice.ts';

	let { chat }: { chat: Chat } = $props();
	let info = $state<SpeechInfo | null>(null);
	let error = $state('');
	let prefs = $state<Record<string, string>>(voicePrefs());
	const initialCallPrefs = voiceCallPrefs();
	let bargeIn = $state<BargeInMode>(initialCallPrefs.bargeIn);
	let wakeWord = $state(initialCallPrefs.wakeWord);
	let pauseMs = $state(initialCallPrefs.pause);
	let chime = $state(initialCallPrefs.chime);
	const vb = $derived(ui($uiLang).voiceBar);

	function updateCallPrefs(patch: { bargeIn?: BargeInMode; wakeWord?: string; pause?: number; chime?: boolean }) {
		if (patch.bargeIn !== undefined) bargeIn = patch.bargeIn;
		if (patch.wakeWord !== undefined) wakeWord = patch.wakeWord;
		if (patch.pause !== undefined) pauseMs = patch.pause;
		if (patch.chime !== undefined) chime = patch.chime;
		saveVoiceCallPrefs({ bargeIn, wakeWord, pause: pauseMs, chime });
		const effectiveWake = wakeWord.trim() || chat.agentName || chat.agent?.name || 'Antigravity';
		if (chat.callActive) void chat.speech.updateDeviceCall({ pause: pauseMs, bargeIn, wakeWord: effectiveWake });
	}

	const SAMPLES: Record<string, string> = {
		zh: '你好，我是你的语音助手。今天有什么可以帮你的？',
		yue: '你好，我係你嘅語音助手。今日有咩可以幫到你？',
		en: "Hello, I'm your voice assistant. What can I do for you today?",
		fr: "Bonjour, je suis votre assistant vocal. Que puis-je faire pour vous aujourd'hui ?",
		de: 'Hallo, ich bin dein Sprachassistent. Was kann ich heute für dich tun?',
		es: 'Hola, soy tu asistente de voz. ¿Qué puedo hacer por ti hoy?',
		pt: 'Olá, sou o seu assistente de voz. O que posso fazer por você hoje?',
		ru: 'Здравствуйте, я ваш голосовой помощник. Чем могу помочь сегодня?',
		ja: 'こんにちは、音声アシスタントです。今日は何をお手伝いしましょうか？',
		ko: '안녕하세요, 음성 도우미입니다. 오늘 무엇을 도와드릴까요?'
	};

	const t = $derived(ui($uiLang).settings.voice);
	const computer = $derived(chat.info?.name ?? 'your computer');
	const speech = $derived(chat.computerSpeech);
	type Voice = SpeechInfo['languages'][string]['voices'][number];
	/** A voice by its name, with its gender unless the name says it ("Female 1"). */
	const label = (v: Voice) => (v.gender && !v.name.toLowerCase().includes(v.gender) ? `${v.name} (${v.gender})` : v.name);
	/** Voices by the model they belong to. */
	const groups = (voices: Voice[]) => {
		const by = new Map<string, Voice[]>();
		for (const v of voices) {
			const group = by.get(v.model);
			if (group) group.push(v);
			else by.set(v.model, [v]);
		}
		return [...by];
	};
	const mb = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`);

	async function load() {
		error = '';
		try {
			info = await chat.speechInfo();
		} catch (e) {
			error = message(e);
		}
	}
	// Again when connected, and when an installation ends.
	$effect(() => {
		// Again as installs come and go: a language that finished shows as installed.
		void Object.keys(chat.speechInstalls).length;
		if (chat.status === 'online' && speech !== 'none') load();
	});

	function choose(lang: string, voice: string) {
		setVoicePref(lang, voice);
		prefs = voicePrefs();
		chat.previewVoice(lang, voice, SAMPLES[lang] ?? 'Hello.');
	}

	// Installed first (the computer's own language at the top), then the rest by name.
	const rows = $derived.by(() => {
		if (!info) return [];
		return Object.entries(info.languages).sort(([a, x], [b, y]) => Number(y.installed) - Number(x.installed) || Number(mine(b)) - Number(mine(a)) || x.name.localeCompare(y.name));
	});
	/** One of the computer's own languages (those it installs by itself). */
	const mine = (lang: string) => (info?.computerLanguages ?? [info?.computer]).includes(lang);
	const install = (lang: string) => chat.speechInstalls[lang] ?? (lang === info?.computer ? chat.speechInstalls['*'] : undefined);
	const percent = (i: { done: number; total: number }) => (i.total ? Math.round((100 * i.done) / i.total) : 0);
</script>

<section class="voice" aria-label="Voice">
	{#if speech === 'none'}
		<p class="note">{t.needUpdate(computer)}</p>
	{:else if chat.status !== 'online'}
		<p class="note">{t.needOnline(computer)}</p>
	{:else}
		<p class="note">{speech === 'ready' ? t.readyDesc(computer) : t.notReadyDesc(computer)}</p>
		{#if error}<p class="note warn">{error}</p>{/if}
		<ul class="langs demo-settings-list">
			{#each rows as [lang, l] (lang)}
				{@const chosen = prefs[lang] && l.voices.some((v) => v.id === prefs[lang]) ? prefs[lang] : l.voice}
				<li class:off={!l.installed}>
					<div class="name">
						<strong>{l.name}</strong>
						{#if mine(lang)}<span class="tag">{t.nativeTag}</span>{/if}
					</div>
					{#if l.installed}
						<div class="controls">
							<select value={chosen} onchange={(e) => choose(lang, e.currentTarget.value)} aria-label={t.voiceFor(l.name)}>
								{#each groups(l.voices) as [model, voices] (model)}
									<optgroup label={model}>
										{#each voices as v (v.id)}
											<option value={v.id}>{label(v)}</option>
										{/each}
									</optgroup>
								{/each}
							</select>
							<button type="button" class="icon demo-icon" onclick={() => chat.previewVoice(lang, chosen, SAMPLES[lang] ?? 'Hello.')} aria-label={t.listenTo(l.name)} title={t.listen}><Icon name="speaker" size={15} /></button>
						</div>
					{:else if install(lang)}
						{@const i = install(lang)!}
						<div class="progress" role="progressbar" aria-valuenow={percent(i)} aria-valuemin="0" aria-valuemax="100" aria-label={t.getting(l.name)}>
							<div class="bar" style:width="{percent(i)}%"></div>
							<span>{i.total ? `${percent(i)}% · ${mb(i.done)} ${t.of} ${mb(i.total)}` : t.starting}</span>
						</div>
					{:else}
						<div class="controls">
							<span class="size">{mb(l.download)}</span>
							<button type="button" class="ghost demo-secondary" onclick={() => chat.installSpeech([lang])}>{t.install}</button>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
		<div class="call-prefs">
			<div class="cp-title">{vb.voiceSettings}</div>
			<div class="cp-seg" role="radiogroup" aria-label={vb.voiceSettings}>
				<button type="button" class:on={bargeIn === 'natural'} onclick={() => updateCallPrefs({ bargeIn: 'natural' })}>{vb.modeNatural}</button>
				<button type="button" class:on={bargeIn === 'wake'} onclick={() => updateCallPrefs({ bargeIn: 'wake' })}>{vb.modeWake}</button>
				<button type="button" class:on={bargeIn === 'tap'} onclick={() => updateCallPrefs({ bargeIn: 'tap' })}>{vb.modeTap}</button>
			</div>
			<p class="cp-hint">{bargeIn === 'wake' ? vb.modeWakeHint : bargeIn === 'tap' ? vb.modeTapHint : vb.modeNaturalHint}</p>
			{#if bargeIn === 'wake'}
				<label class="cp-field">
					<span>{vb.wakeWordLabel}</span>
					<input type="text" value={wakeWord} oninput={(e) => updateCallPrefs({ wakeWord: e.currentTarget.value })} placeholder={vb.wakeWordPlaceholder} />
				</label>
			{/if}
			<div class="cp-row">
				<span class="cp-label">{vb.pauseLabel}</span>
				<div class="cp-seg compact">
					<button type="button" class:on={pauseMs === 1000} onclick={() => updateCallPrefs({ pause: 1000 })}>{vb.pauseFast}</button>
					<button type="button" class:on={pauseMs === 1500} onclick={() => updateCallPrefs({ pause: 1500 })}>{vb.pauseBalanced}</button>
					<button type="button" class:on={pauseMs === 2200} onclick={() => updateCallPrefs({ pause: 2200 })}>{vb.pausePatient}</button>
				</div>
			</div>
			<label class="cp-check">
				<input type="checkbox" checked={chime} onchange={(e) => updateCallPrefs({ chime: e.currentTarget.checked })} />
				<span>{vb.chimeLabel}</span>
			</label>
		</div>
		<p class="foot">{t.footnote(computer)}</p>
	{/if}
</section>

<style>
	.voice {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.note,
	.foot {
		margin: 0;
		font-size: 13px;
		line-height: 1.5;
		color: var(--muted);
	}
	.foot {
		font-size: 12px;
	}
	.call-prefs {
		border: 1px solid var(--line);
		border-radius: 10px;
		background: var(--card);
		padding: 12px;
		display: grid;
		gap: 8px;
	}
	.cp-title {
		font-size: 13px;
		font-weight: 600;
	}
	.cp-seg {
		display: grid;
		grid-template-columns: repeat(3, 1fr);
		gap: 4px;
		padding: 3px;
		border-radius: 8px;
		background: var(--panel);
		border: 1px solid var(--line);
	}
	.cp-seg button {
		all: unset;
		cursor: pointer;
		text-align: center;
		font-size: 12px;
		font-weight: 500;
		padding: 5px 6px;
		border-radius: 6px;
		color: var(--muted);
	}
	.cp-seg button.on {
		background: var(--card);
		color: var(--text);
		box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
	}
	.cp-hint {
		margin: 0;
		font-size: 12px;
		color: var(--muted);
		line-height: 1.45;
	}
	.cp-field {
		display: grid;
		gap: 4px;
		font-size: 12px;
		color: var(--muted);
	}
	.cp-field input {
		font: inherit;
		font-size: 13px;
		padding: 6px 8px;
		border: 1px solid var(--line);
		border-radius: 6px;
		background: var(--bg);
		color: var(--text);
	}
	.cp-row {
		display: grid;
		gap: 4px;
	}
	.cp-label {
		font-size: 12px;
		color: var(--muted);
	}
	.cp-check {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-size: 12.5px;
		cursor: pointer;
	}
	.warn {
		color: var(--bad);
	}
	li {
		min-height: 36px;
	}
	li.off .name strong {
		color: var(--muted);
		font-weight: 500;
	}
	.name {
		display: flex;
		align-items: center;
		gap: 8px;
		min-width: 0;
		font-size: 13.5px;
		flex-wrap: wrap;
	}
	.tag {
		font-size: 11px;
		color: var(--accent);
		background: var(--accent-soft);
		border: 1px solid var(--accent-line);
		border-radius: 4px;
		padding: 1px 6px;
		white-space: nowrap;
	}
	.controls {
		display: flex;
		align-items: center;
		gap: 6px;
		flex: none;
	}
	select {
		font: inherit;
		font-size: 13px;
		color: var(--text);
		background: var(--card);
		border: 1px solid var(--line);
		border-radius: 6px;
		padding: 5px 8px;
		max-width: 210px;
	}
	button.ghost {
		padding: 5px 12px;
	}
	.size {
		font-family: var(--mono);
		font-size: 11.5px;
		color: var(--muted);
	}
	.progress {
		position: relative;
		width: 200px;
		height: 24px;
		border-radius: 6px;
		background: var(--panel);
		border: 1px solid var(--line);
		overflow: hidden;
		flex: none;
	}
	.bar {
		position: absolute;
		inset: 0 auto 0 0;
		background: var(--accent-soft);
		border-right: 2px solid var(--accent);
		transition: width 0.4s;
	}
	.progress span {
		position: relative;
		display: block;
		text-align: center;
		font-family: var(--mono);
		font-size: 11px;
		line-height: 22px;
		color: var(--text);
	}
	@media (max-width: 560px) {
		li {
			flex-direction: column;
			align-items: stretch;
		}
		select {
			max-width: none;
			flex: 1;
		}
	}
</style>
