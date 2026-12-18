// Speech on the computer (webacp 0.10+, PROTOCOL §3.8): the languages it can recognise and read,
// each with its voices (several models, several speakers: an "accent" is a voice), the recogniser it
// uses, and for a language not installed yet the size of its download. `_webacp/speech/info` says
// what there is; `_webacp/speech/install` downloads a language (progress comes as
// `_webacp/speech/progress`). Nothing is downloaded into the browser.
import { isObject, num, str } from './util.ts';

export interface SpeechVoice {
	/** `model:voice`, as `_webacp/speech/say` and `_webacp/voice/call` take it. */
	id: string;
	name: string;
	gender?: string;
	model: string;
}

export interface SpeechLanguage {
	/** BCP-47 (`zh`, `yue`, `en` …). */
	code: string;
	name: string;
	installed: boolean;
	/** Bytes to download when not installed. */
	download: number;
	/** The voice in use when the page names none. */
	voice: string;
	recognizer: string;
	voices: SpeechVoice[];
	/** One of the computer's own languages (it installs those by itself). */
	own: boolean;
}

export interface SpeechInstall {
	lang: string;
	done: number;
	total: number;
}

export interface ComputerSpeech {
	languages: SpeechLanguage[];
	installing: SpeechInstall[];
}

const install = (x: unknown): SpeechInstall | null =>
	isObject(x) && typeof x.lang === 'string' ? { lang: str(x.lang, 40), done: Math.max(0, num(x.done)), total: Math.max(0, num(x.total)) } : null;

/** `_webacp/speech/info`'s answer, checked; installed languages first (the computer's own on top), then by name. */
export function parseSpeechInfo(r: unknown): ComputerSpeech | null {
	if (!isObject(r) || !isObject(r.languages)) return null;
	const own = new Set<string>([...(Array.isArray(r.computerLanguages) ? r.computerLanguages : []), r.computer].filter((x): x is string => typeof x === 'string'));
	const languages: SpeechLanguage[] = [];
	for (const [code, l] of Object.entries(r.languages).slice(0, 64)) {
		if (!isObject(l) || !/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(code)) continue;
		const voices = (Array.isArray(l.voices) ? l.voices : [])
			.filter((v: unknown): v is Record<string, unknown> => isObject(v) && typeof v.id === 'string')
			.slice(0, 100)
			.map((v) => ({ id: str(v.id, 120), name: str(v.name, 80) || str(v.id, 80), ...(typeof v.gender === 'string' ? { gender: str(v.gender, 20) } : {}), model: str(v.model, 80) }));
		languages.push({
			code,
			name: str(l.name, 60) || code,
			installed: l.installed === true,
			download: Math.max(0, num(l.download)),
			voice: str(l.voice, 120),
			recognizer: str(l.recognizer, 80),
			voices,
			own: own.has(code),
		});
	}
	// The computer's main language first, then its other own ones, then by name.
	const rank = (l: SpeechLanguage) => (l.code === r.computer ? 2 : l.own ? 1 : 0);
	languages.sort((a, b) => Number(b.installed) - Number(a.installed) || rank(b) - rank(a) || a.name.localeCompare(b.name));
	const installing = (Array.isArray(r.installing) ? r.installing : r.installing ? [r.installing] : []).map(install).filter((x): x is SpeechInstall => !!x);
	return { languages, installing };
}

/** `_webacp/speech/progress`, checked. */
export const parseSpeechProgress = (p: unknown): SpeechInstall | null => install(p);

/** The voices of a language by the model they belong to, in order. */
export function voicesByModel(voices: readonly SpeechVoice[]): [string, SpeechVoice[]][] {
	const by = new Map<string, SpeechVoice[]>();
	for (const v of voices) by.set(v.model, [...(by.get(v.model) ?? []), v]);
	return [...by];
}
