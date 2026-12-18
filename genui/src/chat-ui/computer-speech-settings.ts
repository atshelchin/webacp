// Settings → Voice → the computer's languages and voices (webacp 0.10+): each installed language
// with its voice (an accent, a speaker: grouped by model) and a sample to listen to, the
// recogniser it uses; each language not installed with its download size and a Download that
// shows the computer's progress. All of it runs on the computer; nothing comes into this browser.
import { type ComputerSpeech, type SpeechInstall, type SpeechLanguage, voicesByModel } from '../chat/computer-speech.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { type Scope, h, icon } from './dom.ts';
import '../i18n/i18n-more.ts';

/** What each language's voice says when listened to. */
const SAMPLES: Record<string, string> = {
	zh: '你好，我是你的语音助手。今天想练点什么？',
	yue: '你好，我係你嘅語音助手。今日想練啲咩？',
	en: "Hello, I'm your voice assistant. What shall we practise today?",
	fr: "Bonjour, je suis votre assistant vocal. Qu'est-ce qu'on pratique aujourd'hui ?",
	de: 'Hallo, ich bin dein Sprachassistent. Was üben wir heute?',
	es: 'Hola, soy tu asistente de voz. ¿Qué practicamos hoy?',
	pt: 'Olá, sou o seu assistente de voz. O que vamos praticar hoje?',
	ru: 'Здравствуйте, я ваш голосовой помощник. Что потренируем сегодня?',
	ja: 'こんにちは、音声アシスタントです。今日は何を練習しましょうか？',
	ko: '안녕하세요, 음성 도우미입니다. 오늘은 무엇을 연습할까요?',
};

const installingOf = (lang: SpeechLanguage, speech: ComputerSpeech) => speech.installing.find((i) => i.lang.split(',').includes(lang.code));

const mb = (bytes: number) => (bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`);

export function computerSpeechSettings(ctx: Ctx, scope: Scope): HTMLElement {
	const { s, hub } = ctx;
	const count = h('span', 'c-set-fold-count');
	const list = h('ul', 'c-speech-langs');
	const problem = h('p', 'c-set-text c-speech-problem');
	problem.hidden = true;
	const fold = h('details', 'c-set-fold c-speech', h('summary', '', h('span', 'c-set-title', s.speechTitle), count), problem, list);
	fold.hidden = true;
	let audio: HTMLAudioElement | null = null;

	const listen = async (lang: SpeechLanguage, voice: string, button: HTMLButtonElement) => {
		// Made in the tap (iOS lets only such an element play later), filled when the computer answers.
		audio?.pause();
		const player = new Audio();
		audio = player;
		button.disabled = true;
		try {
			const clip = await hub.current.peek().sampleVoice(lang.code, voice, SAMPLES[lang.code.split('-')[0]!] ?? SAMPLES.en!);
			if (!clip || audio !== player) return;
			const bytes = Uint8Array.from(atob(clip.data), (c) => c.charCodeAt(0));
			player.src = URL.createObjectURL(new Blob([bytes], { type: clip.mimeType }));
			player.addEventListener('ended', () => URL.revokeObjectURL(player.src), { once: true });
			await player.play();
		} catch (e) {
			ctx.toast(t(s.speechNotDone, { error: e instanceof Error ? e.message : String(e) }), 'error');
		} finally {
			button.disabled = false;
		}
	};

	/** A language's row; `progress` moves its download bar in place. */
	interface Row {
		li: HTMLElement;
		progress?: (going: SpeechInstall) => void;
	}
	let rows = new Map<string, Row & { key: string }>();

	const row = (lang: SpeechLanguage, speech: ComputerSpeech): Row => {
		const name = h('div', 'c-speech-name', h('strong', '', lang.name));
		if (lang.own) name.append(h('span', 'c-speech-tag', s.speechOwn));
		const li = h('li', 'c-speech-lang', name);
		li.toggleAttribute('data-off', !lang.installed);
		if (lang.installed) {
			const chosen = hub.computerVoices.peek()[lang.code];
			const current = chosen && lang.voices.some((v) => v.id === chosen) ? chosen : lang.voice;
			const select = h('select', 'g-input g-select c-speech-voice');
			select.setAttribute('aria-label', t(s.speechVoiceFor, { language: lang.name }));
			for (const [model, voices] of voicesByModel(lang.voices)) {
				const group = h('optgroup');
				group.label = model;
				for (const v of voices) {
					const o = h('option', '', v.name + (v.gender ? ` · ${v.gender === 'female' ? s.speechFemale : v.gender === 'male' ? s.speechMale : v.gender}` : ''));
					o.value = v.id;
					group.append(o);
				}
				select.append(group);
			}
			select.value = current;
			const play = h('button', 'c-icon-btn c-small', icon('volume-2', { size: 16 }));
			play.type = 'button';
			play.title = s.speechListen;
			play.setAttribute('aria-label', t(s.speechListenTo, { language: lang.name }));
			select.addEventListener('change', () => {
				hub.setComputerVoice(lang.code, select.value);
				void listen(lang, select.value, play);
			});
			play.addEventListener('click', () => void listen(lang, select.value, play));
			li.append(h('div', 'c-speech-controls', h('span', 'g-field g-field-select c-pick c-speech-pick', select), play));
			if (lang.recognizer) li.append(h('p', 'c-speech-note', t(s.speechRecognizer, { name: lang.recognizer })));
			return { li };
		}
		const going = installingOf(lang, speech);
		if (going) {
			const fill = h('div', 'c-speech-bar');
			const text = h('span');
			const bar = h('div', 'c-speech-progress', fill, text);
			bar.setAttribute('role', 'progressbar');
			bar.setAttribute('aria-label', t(s.speechGetting, { language: lang.name }));
			const progress = (now: SpeechInstall) => {
				const pct = now.total ? Math.min(100, Math.round((now.done / now.total) * 100)) : 0;
				text.textContent = now.total ? `${pct}% · ${mb(now.done)} / ${mb(now.total)}` : s.speechStarting;
				bar.setAttribute('aria-valuenow', String(pct));
				fill.style.width = `${pct}%`;
			};
			progress(going);
			li.append(bar);
			return { li, progress };
		}
		const get = h('button', 'g-button c-chip-btn', s.speechDownload);
		get.type = 'button';
		get.addEventListener('click', () => {
			problem.hidden = true;
			hub.installSpeech(lang.code).catch((e: unknown) => {
				problem.textContent = t(s.speechNotDone, { error: e instanceof Error ? e.message : String(e) });
				problem.hidden = false;
			});
		});
		li.append(h('div', 'c-speech-controls', lang.download ? h('span', 'c-speech-size', mb(lang.download)) : '', get));
		return { li };
	};

	scope.effect(() => {
		const info = hub.info.get();
		const speech = hub.computerSpeech.get();
		fold.hidden = info?.speech?.engine !== 'webacp-speech';
		if (fold.hidden) return;
		if (!speech) {
			count.textContent = '';
			rows = new Map();
			list.replaceChildren(h('li', 'c-set-text', s.speechAsking));
			return;
		}
		const installed = speech.languages.filter((l) => l.installed).length;
		count.textContent = t(s.speechInstalledCount, { n: installed });
		// A row is made again only when what it shows changed: progress moves its bar in place, and
		// a voice picker someone has open stays open while another language downloads (the voice picked
		// is not part of it: the picker shows it already, and keeps its focus).
		const next = new Map<string, Row & { key: string }>();
		for (const l of speech.languages) {
			const going = installingOf(l, speech);
			const key = JSON.stringify([l, !!going]);
			const kept = rows.get(l.code);
			if (kept?.key === key) {
				if (going) kept.progress?.(going);
				next.set(l.code, kept);
			} else next.set(l.code, { ...row(l, speech), key });
		}
		rows = next;
		const order = [...next.values()].map((r) => r.li);
		if (order.length !== list.children.length || order.some((li, i) => list.children[i] !== li)) list.replaceChildren(...order);
	});
	// Asked each time Settings opens (installs may have finished meanwhile).
	void hub.loadComputerSpeech();
	return fold;
}
