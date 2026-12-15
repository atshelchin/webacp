// Choosing a browser voice: speechSynthesis.getVoices() ranked for a wanted
// language by rules (language and region first, then quality tier by name / URI,
// novelty and formant voices last, then the browser's default and a stable
// preference). Pure: the list goes in, the ranking comes out; only
// `loadVoices` touches the browser.

/** What speechSynthesis.getVoices() reports for one voice. */
export interface VoiceLike {
	name: string;
	lang: string;
	localService: boolean;
	default: boolean;
	voiceURI: string;
}

/**
 * natural: neural voices (Edge "Online (Natural)", Chrome "Google …", Apple Premium, Siri);
 * enhanced: Apple Enhanced; standard: ordinary compact voices; basic: novelty, formant
 * (Eloquence) and the old robotic voices.
 */
export type VoiceTier = 'natural' | 'enhanced' | 'standard' | 'basic';

export interface RankedVoice {
	voice: VoiceLike;
	tier: VoiceTier;
	/** 3: language and region, 2: same language other region, 1: related (Cantonese ↔ Mandarin). */
	match: number;
	/** Fires `boundary` events per word: false for Chrome's remote "Google …" voices; null: unknown. */
	boundaries: boolean | null;
	score: number;
}

/** A BCP 47 tag as language + region, `_` or `-`, any case; Chinese by spoken language (cmn / yue). */
export function parseTag(tag: string): { lang: string; region: string } {
	const parts = tag.trim().replace(/_/g, '-').split('-').filter(Boolean);
	let lang = (parts[0] ?? '').toLowerCase();
	let region = '';
	let script = '';
	for (const p of parts.slice(1)) {
		if (/^[a-z]{4}$/i.test(p)) script = p.toLowerCase();
		else if (/^([a-z]{2}|\d{3})$/i.test(p)) region ||= p.toUpperCase();
		else if (lang === 'zh' && /^(yue|cmn)$/i.test(p)) lang = p.toLowerCase();
	}
	if (lang === 'zh') {
		if (region === 'HK' || region === 'MO') lang = 'yue';
		else {
			lang = 'cmn';
			if (!region) region = script === 'hant' ? 'TW' : 'CN';
		}
	}
	if (lang === 'yue' && !region) region = 'HK';
	if (lang === 'cmn' && !region) region = 'CN';
	return { lang, region };
}

/** 3 same language and region, 2 same language, 1 a related language, 0 none. */
export function languageMatch(voiceLang: string, wanted: string): number {
	const v = parseTag(voiceLang);
	const w = parseTag(wanted);
	if (!v.lang || !w.lang) return 0;
	if (v.lang === w.lang) return !w.region || v.region === w.region ? 3 : 2;
	const chinese = (l: string) => l === 'cmn' || l === 'yue';
	if (chinese(v.lang) && chinese(w.lang)) return 1;
	// Norwegian Bokmål is often reported as "no".
	if ((v.lang === 'no' && w.lang === 'nb') || (v.lang === 'nb' && w.lang === 'no')) return 2;
	return 0;
}

// The novelty voices macOS ships (and the old robotic ones), and the Eloquence
// formant family present for many languages: matched by the name before any
// " (Language (Region))" suffix the system adds.
const NOVELTY = new Set(['albert', 'bad news', 'bahh', 'bells', 'boing', 'bubbles', 'cellos', 'deranged', 'good news', 'hysterical', 'jester', 'organ', 'pipe organ', 'superstar', 'trinoids', 'whisper', 'wobble', 'zarvox', 'fred', 'junior', 'kathy', 'ralph', 'agnes', 'bruce', 'vicki', 'victoria', 'princess']);
const ELOQUENCE = new Set(['eddy', 'flo', 'grandma', 'grandpa', 'reed', 'rocko', 'sandy', 'shelley']);
const PREMIUM = /\(premium\)|（premium）|高音质|高音質|高品質|プレミアム|프리미엄|\(prémium\)/i;
const ENHANCED = /\(enhanced\)|（enhanced）|优化音质|優化音質|拡張|향상된|\(verbessert\)|\(améliorée\)|\(mejorada\)|\(migliorata\)|\(melhorada\)/i;

const baseName = (name: string) =>
	name
		.replace(/\s*[(（].*$/, '')
		.replace(/\s+-\s+.*$/, '')
		.trim()
		.toLowerCase();

/** A novelty or formant (Eloquence) voice: robotic, never chosen when another exists. */
export function isBasicVoice(v: Pick<VoiceLike, 'name' | 'voiceURI'>): boolean {
	const uri = v.voiceURI.toLowerCase();
	if (uri.includes('com.apple.eloquence.') || /espeak/.test(uri) || /espeak/i.test(v.name)) return true;
	const m = /^com\.apple\.speech\.synthesis\.voice\.([a-z]+)/.exec(uri);
	if (m && (NOVELTY.has(m[1]!) || NOVELTY.has(m[1]!.replace(/news$/, ' news')) || ELOQUENCE.has(m[1]!))) return true;
	if (/^com\.apple\.voice\.(compact|enhanced|premium)\./.test(uri)) return false;
	const base = baseName(v.name);
	return NOVELTY.has(base) || ELOQUENCE.has(base);
}

export function voiceTier(v: VoiceLike): VoiceTier {
	const name = v.name;
	const uri = v.voiceURI.toLowerCase();
	if (isBasicVoice(v)) return 'basic';
	if (PREMIUM.test(name) || uri.includes('.premium.') || uri.includes('premium')) return 'natural';
	if (/\bsiri\b/i.test(name) || uri.includes('siri')) return 'natural';
	if (/\bnatural\b/i.test(name) || /online \(natural\)/i.test(name)) return 'natural';
	if (/^google\s/i.test(name) && !v.localService) return 'natural';
	if (ENHANCED.test(name) || uri.includes('.enhanced.') || uri.includes('enhanced')) return 'enhanced';
	return 'standard';
}

/** Whether the voice fires per-word `boundary` events (Chrome's remote Google voices fire none). */
export function reportsBoundaries(v: VoiceLike): boolean | null {
	if (/^google\s/i.test(v.name) && !v.localService) return false;
	if (v.localService) return true;
	if (/online \(natural\)|\bnatural\b/i.test(v.name)) return true;
	return null;
}

const TIER_SCORE: Record<VoiceTier, number> = { natural: 300, enhanced: 200, standard: 100, basic: 0 };

/**
 * Within a tier: offline premium before a remote voice (no network, boundaries, no
 * 15-second cut-off), Apple Premium > Enhanced > default, a voice that is the
 * browser's default for the language, then voices that sound good among the ordinary
 * ones. The list order (alphabetical on macOS) never decides by itself.
 */
function bonus(v: VoiceLike, tier: VoiceTier): number {
	let b = 0;
	const uri = v.voiceURI.toLowerCase();
	if (tier === 'natural') {
		if (PREMIUM.test(v.name) || uri.includes('premium')) b += 30;
		else if (/natural/i.test(v.name) || /siri/i.test(v.name + uri)) b += 20;
		// "Google …" (remote, no word boundaries): still natural, after local neural voices.
	}
	if (v.localService) b += 4;
	if (v.default) b += 8;
	if (tier === 'standard' && GOOD_STANDARD.has(baseName(v.name))) b += 6;
	// Multilingual neural voices read a mixed sentence well.
	if (/multilingual/i.test(v.name)) b += 2;
	return b;
}

// Tie-breakers among ordinary voices of one language (the newer Apple and Microsoft
// voices); not a whitelist: any other voice still ranks by the rules above.
const GOOD_STANDARD = new Set(['samantha', 'alex', 'ava', 'allison', 'susan', 'daniel', 'serena', 'karen', 'moira', 'tessa', 'tingting', 'ting-ting', 'meijia', 'mei-jia', 'sinji', 'sin-ji', 'kyoko', 'otoya', 'yuna', 'anna', 'thomas', 'amélie', 'monica', 'mónica', 'paulina', 'alice', 'luciana', 'joana', 'milena', 'microsoft aria', 'microsoft jenny', 'microsoft zira', 'microsoft huihui', 'microsoft hanhan', 'microsoft tracy', 'microsoft haruka', 'microsoft hedda', 'microsoft katja']);

/**
 * The voices for `wanted` (a BCP 47 tag), best first. Voices of the exact language
 * and region come first; other regions of the same language only when none exists;
 * novelty / formant voices last (and only when nothing else speaks the language).
 */
export function rankVoices(list: readonly VoiceLike[], wanted: string): RankedVoice[] {
	const out: RankedVoice[] = [];
	list.forEach((voice, order) => {
		const match = languageMatch(voice.lang, wanted);
		if (!match) return;
		const tier = voiceTier(voice);
		// Region first, then tier: an en-US natural voice never loses to an en-GB one,
		// but a basic voice of the right region loses to a good one of another region.
		const regionScore = tier === 'basic' ? -1000 + match * 10 : match * 1000;
		const score = regionScore + TIER_SCORE[tier] + bonus(voice, tier) - order * 1e-4;
		out.push({ voice, tier, match, boundaries: reportsBoundaries(voice), score });
	});
	return out.sort((a, b) => b.score - a.score);
}

/** The voice to use: the person's choice when it still exists, else the best ranked. */
export function pickVoice(list: readonly VoiceLike[], wanted: string, chosen?: string | null): RankedVoice | null {
	const ranked = rankVoices(list, wanted);
	if (chosen) {
		const own = ranked.find((r) => r.voice.voiceURI === chosen || r.voice.name === chosen);
		if (own) return own;
	}
	return ranked[0] ?? null;
}

/** The best local voice (for when a remote one fails). */
export function localFallback(list: readonly VoiceLike[], wanted: string): RankedVoice | null {
	return rankVoices(list, wanted).find((r) => r.voice.localService) ?? null;
}

/** Whether only standard / basic voices exist for the language (a hint to install better ones). */
export function onlyPlainVoices(ranked: readonly RankedVoice[]): boolean {
	return !ranked.some((r) => r.match >= 2 && (r.tier === 'natural' || r.tier === 'enhanced'));
}

type SynthLike = Pick<SpeechSynthesis, 'getVoices' | 'addEventListener' | 'removeEventListener'>;

/** The browser's voices; Chrome reports none until `voiceschanged`: waits up to `ms`. */
export function loadVoices(synth: SynthLike | null = typeof speechSynthesis === 'undefined' ? null : speechSynthesis, ms = 1500): Promise<VoiceLike[]> {
	if (!synth) return Promise.resolve([]);
	const now = synth.getVoices();
	if (now.length) return Promise.resolve(now);
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			synth.removeEventListener('voiceschanged', done);
			resolve(synth.getVoices());
		};
		const timer = setTimeout(done, ms);
		synth.addEventListener('voiceschanged', done);
	});
}

/** The full tag to speak a language in: the page's own region when it speaks it, else a common one. */
export function regionalTag(lang: string, preferred: readonly string[] = []): string {
	const base = lang.toLowerCase().split(/[-_]/)[0]!;
	if (/[-_]/.test(lang)) return lang.replace(/_/g, '-');
	for (const p of preferred) if (p.toLowerCase().split(/[-_]/)[0] === base && /[-_]/.test(p)) return p.replace(/_/g, '-');
	return DEFAULT_REGION[base] ?? lang;
}
const DEFAULT_REGION: Record<string, string> = { en: 'en-US', zh: 'zh-CN', ja: 'ja-JP', ko: 'ko-KR', de: 'de-DE', fr: 'fr-FR', es: 'es-ES', pt: 'pt-BR', it: 'it-IT', ru: 'ru-RU', nl: 'nl-NL', pl: 'pl-PL', sv: 'sv-SE', tr: 'tr-TR', vi: 'vi-VN', th: 'th-TH', ar: 'ar-SA', hi: 'hi-IN', id: 'id-ID', uk: 'uk-UA', yue: 'zh-HK' };
