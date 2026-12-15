<script lang="ts">
	// Voice settings (webacp DESIGN.md §18): speech runs on the computer, never in this browser. Each language the
	// computer can speak: its voice (kept in this browser, sent with every reading), a sample to listen to, and for a
	// language not installed yet its download, which the computer makes once.
	import Icon from '../ui/Icon.svelte';
	import { message, type Chat, type SpeechInfo } from '../chat/chat.svelte.ts';
	import { setVoicePref, voicePrefs } from './voice.ts';

	let { chat }: { chat: Chat } = $props();
	let info = $state<SpeechInfo | null>(null);
	let error = $state('');
	let prefs = $state<Record<string, string>>(voicePrefs());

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

	const computer = $derived(chat.info?.name ?? 'your computer');
	const speech = $derived(chat.computerSpeech);
	type Voice = SpeechInfo['languages'][string]['voices'][number];
	/** A voice by its name, with its gender unless the name says it ("Female 1"). */
	const label = (v: Voice) => (v.gender && !v.name.toLowerCase().includes(v.gender) ? `${v.name} (${v.gender})` : v.name);
	/** Voices by the model they belong to. */
	const groups = (voices: Voice[]) => {
		const by = new Map<string, Voice[]>();
		for (const v of voices) by.set(v.model, [...(by.get(v.model) ?? []), v]);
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
	/** This language's install, if one is going on ('*': the computer's own languages, asked without naming them). */
	/** One of the computer's own languages (those it installs by itself). */
	const mine = (lang: string) => (info?.computerLanguages ?? [info?.computer]).includes(lang);
	const install = (lang: string) => chat.speechInstalls[lang] ?? (lang === info?.computer ? chat.speechInstalls['*'] : undefined);
	const percent = (i: { done: number; total: number }) => (i.total ? Math.round((100 * i.done) / i.total) : 0);
</script>

<section class="voice" aria-label="Voice">
	{#if speech === 'none'}
		<p class="note">
			Replies are read with this browser's voice, and voice messages go to the agent as recordings. Update webacp on {computer} (0.10 or later) to have it read aloud and hear you, in natural voices, on the computer.
		</p>
	{:else if chat.status !== 'online'}
		<p class="note">Connect to {computer} to choose its voices.</p>
	{:else}
		<p class="note">
			{#if speech === 'ready'}
				{computer} reads replies aloud and hears your voice messages, on the computer: nothing goes to an online service or into this browser.
			{:else}
				{computer} has no speech yet. Until it has, this browser's voice reads replies and voice messages go to the agent as recordings.
			{/if}
		</p>
		{#if error}<p class="note warn">{error}</p>{/if}
		<ul class="langs">
			{#each rows as [lang, l] (lang)}
				{@const chosen = prefs[lang] && l.voices.some((v) => v.id === prefs[lang]) ? prefs[lang] : l.voice}
				<li class:off={!l.installed}>
					<div class="name">
						<strong>{l.name}</strong>
						{#if mine(lang)}<span class="tag">this computer's language</span>{/if}
					</div>
					{#if l.installed}
						<div class="controls">
							<select value={chosen} onchange={(e) => choose(lang, e.currentTarget.value)} aria-label="Voice for {l.name}">
								{#each groups(l.voices) as [model, voices] (model)}
									<optgroup label={model}>
										{#each voices as v (v.id)}
											<option value={v.id}>{label(v)}</option>
										{/each}
									</optgroup>
								{/each}
							</select>
							<button type="button" class="icon" onclick={() => chat.previewVoice(lang, chosen, SAMPLES[lang] ?? 'Hello.')} aria-label="Listen to the voice for {l.name}" title="Listen"><Icon name="speaker" size={15} /></button>
						</div>
					{:else if install(lang)}
						{@const i = install(lang)!}
						<div class="progress" role="progressbar" aria-valuenow={percent(i)} aria-valuemin="0" aria-valuemax="100" aria-label="Getting {l.name}">
							<div class="bar" style:width="{percent(i)}%"></div>
							<span>{i.total ? `${percent(i)}% · ${mb(i.done)} of ${mb(i.total)}` : 'Starting…'}</span>
						</div>
					{:else}
						<div class="controls">
							<span class="size">{mb(l.download)}</span>
							<button type="button" class="ghost" onclick={() => chat.installSpeech([lang])}>Install</button>
						</div>
					{/if}
				</li>
			{/each}
		</ul>
		<p class="foot">Voices and recognizers are open models, downloaded once to {computer} from models.webacp.dev.</p>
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
	.warn {
		color: var(--bad);
	}
	.langs {
		list-style: none;
		margin: 0;
		padding: 0;
		border: 1px solid var(--line);
		border-radius: 10px;
		overflow: hidden;
	}
	li {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 12px;
		padding: 10px 12px;
		min-height: 36px;
	}
	li + li {
		border-top: 1px solid var(--line);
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
		font-size: 14px;
	}
	.tag {
		font-size: 11px;
		color: var(--accent);
		background: var(--accent-soft);
		border-radius: 999px;
		padding: 1px 8px;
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
		background: var(--bg);
		border: 1px solid var(--line);
		border-radius: 8px;
		padding: 5px 8px;
		max-width: 220px;
	}
	button.icon {
		all: unset;
		cursor: pointer;
		width: 30px;
		height: 30px;
		border-radius: 8px;
		display: grid;
		place-items: center;
		color: var(--muted);
	}
	button.icon:hover {
		background: var(--hover);
		color: var(--text);
	}
	button.ghost {
		font-size: 13px;
		font-weight: 500;
		padding: 5px 12px;
		border-radius: 8px;
		background: var(--bg);
		color: var(--text);
		border: 1px solid var(--line);
	}
	button.ghost:hover:not(:disabled) {
		background: var(--hover);
	}
	.size {
		font-size: 12px;
		color: var(--muted);
	}
	.progress {
		position: relative;
		width: 200px;
		height: 22px;
		border-radius: 999px;
		background: var(--hover);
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
		font-size: 11.5px;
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
