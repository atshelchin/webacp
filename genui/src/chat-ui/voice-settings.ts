// Settings → Voice: who reads replies (the computer or this browser), the reading
// speed, and for the browser's voice a choice per language actually used (the
// page's and those of the current conversation): best matches first with their
// quality tier, a ▶ sample, and one calm hint when only plain voices exist.
import { RATES } from '../chat/read-along.ts';
import { languagesIn } from '../chat/speech-text.ts';
import { readsAloudWith } from '../chat/device-voice.ts';
import { type RankedVoice, type VoiceLike, loadVoices, onlyPlainVoices, rankVoices } from '../chat/voices.ts';
import { t } from '../i18n/i18n.ts';
import type { Ctx } from './context.ts';
import { type Scope, h, iconButton } from './dom.ts';
import '../i18n/i18n-more.ts';

/** At most this many voices per language (the best ones). */
const SHOWN = 6;

type Segmented = <T extends string>(label: string, choices: [T, string][], current: () => T, set: (v: T) => void) => HTMLElement;

/** The speed control and the browser's voices (shown when the browser reads). */
export function voiceSettings(ctx: Ctx, scope: Scope, segmented: Segmented): HTMLElement[] {
	const { s, hub } = ctx;
	const ra = hub.readAlong;
	const speed = segmented<string>(
		s.voiceSpeed,
		RATES.map((r) => [String(r), `${r}×`] as [string, string]),
		() => String(ra.rate.peek()),
		(v) => ra.setRate(Number(v)),
	);
	speed.classList.add('c-voice-speed');
	const voices = h('div', 'c-voice-langs');
	const browser = h('div', 'c-set', h('h4', 'c-tool-group-title', s.voiceBrowserVoices), h('p', 'c-set-text', s.voiceBrowserNote), voices);
	scope.effect(() => {
		browser.hidden = readsAloudWith(hub.info.get(), hub.voiceOut.get(), hub.voiceOutChosen.get()) === 'computer';
	});

	const synth = typeof speechSynthesis === 'undefined' ? null : speechSynthesis;
	let list: VoiceLike[] = [];
	const names = (() => {
		try {
			return new Intl.DisplayNames([ctx.lang === 'zh' ? 'zh-CN' : 'en'], { type: 'language' });
		} catch {
			return null;
		}
	})();
	const languageName = (tag: string) => {
		try {
			return names?.of(tag) ?? tag;
		} catch {
			return tag;
		}
	};
	const paint = () => {
		if (!synth) return voices.replaceChildren(h('p', 'c-set-text', s.voiceNoSpeech));
		if (!list.length) return voices.replaceChildren(h('p', 'c-set-text', s.voiceLoading));
		const page = ra.language();
		const texts = hub.current
			.peek()
			.items.peek()
			.flatMap((i) => (i.kind === 'agent' ? [i.text] : []))
			.slice(-30);
		const langs = [...new Set([page, ...languagesIn(texts, page)])];
		voices.replaceChildren(...langs.map((lang) => languageBlock(lang)));
	};
	const languageBlock = (lang: string) => {
		const name = languageName(lang);
		const all = rankVoices(list, lang);
		// Other regions of the language are offered; a related language (Cantonese for Mandarin) only when nothing closer exists.
		const closest = Math.max(0, ...all.map((r) => r.match));
		const ranked = all.filter((r) => r.match >= Math.min(closest, 2));
		const good = ranked.filter((r) => r.tier !== 'basic');
		const shown = (good.length ? good : ranked).slice(0, SHOWN);
		const block = h('div', 'c-voice-lang', h('h5', 'c-voice-lang-title', t(s.voiceFor, { language: name })));
		if (!shown.length) {
			block.append(h('p', 'c-set-text', t(s.voiceNone, { language: name })));
			return block;
		}
		const group = h('ul', 'c-voice-list');
		group.setAttribute('role', 'radiogroup');
		group.setAttribute('aria-label', t(s.voiceFor, { language: name }));
		const chosen = () => {
			const own = ra.voices.peek()[lang];
			return shown.find((r) => r.voice.voiceURI === own)?.voice.voiceURI ?? shown[0]!.voice.voiceURI;
		};
		const picks: HTMLButtonElement[] = [];
		const check = () => {
			const on = chosen();
			for (const b of picks) {
				const yes = b.dataset.uri === on;
				b.setAttribute('aria-checked', String(yes));
				b.tabIndex = yes ? 0 : -1;
			}
		};
		shown.forEach((r, i) => group.append(voiceRow(lang, r, picks, i, check)));
		check();
		block.append(group);
		if (onlyPlainVoices(ranked)) block.append(h('p', 'c-voice-hint', hintFor(name)));
		return block;
	};
	const voiceRow = (lang: string, r: RankedVoice, picks: HTMLButtonElement[], i: number, check: () => void) => {
		const pick = h('button', 'c-voice-pick', h('span', 'c-voice-dot'), h('span', 'c-voice-name', r.voice.name), h('span', 'c-voice-tier', tierName(r.tier)));
		pick.type = 'button';
		pick.setAttribute('role', 'radio');
		pick.dataset.uri = r.voice.voiceURI;
		(pick.lastChild as HTMLElement).dataset.tier = r.tier;
		if (!r.voice.localService) pick.append(h('span', 'c-voice-online', s.voiceOnline));
		pick.addEventListener('click', () => {
			ra.setVoice(lang, r.voice.voiceURI);
			check();
		});
		pick.addEventListener('keydown', (e) => {
			if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
			e.preventDefault();
			const next = picks[(i + (e.key === 'ArrowDown' ? 1 : picks.length - 1)) % picks.length]!;
			next.click();
			next.focus();
		});
		picks.push(pick);
		const sample = iconButton('play', t(s.voiceSample, { name: r.voice.name }), () => void ra.sample(lang, r.voice.voiceURI), 'c-icon-btn c-small', 15);
		return h('li', 'c-voice-row', pick, sample);
	};
	const tierName = (tier: RankedVoice['tier']) => ({ natural: s.tierNatural, enhanced: s.tierEnhanced, standard: s.tierStandard, basic: s.tierBasic })[tier];
	const hintFor = (language: string) => {
		const ua = globalThis.navigator?.userAgent ?? '';
		if (/Macintosh|Mac OS X/.test(ua) && !/iPhone|iPad|Mobile/.test(ua)) return t(s.voiceHintMac, { language });
		if (/Windows/.test(ua) && !/Edg\//.test(ua)) return s.voiceHintWindows;
		return s.voiceHintOnline;
	};

	paint();
	if (synth) {
		void loadVoices(synth, 3000).then((v) => {
			if (scope.disposed) return;
			list = v;
			paint();
		});
		const changed = () => {
			list = synth.getVoices();
			paint();
		};
		synth.addEventListener('voiceschanged', changed);
		scope.add(() => synth.removeEventListener('voiceschanged', changed));
	}
	return [h('div', 'c-field', h('span', 'c-field-label', s.voiceSpeed), speed), browser];
}
