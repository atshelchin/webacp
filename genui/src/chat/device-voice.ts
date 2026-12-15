// What the computer does with voice, by its WebACP version (webacp docs/PROTOCOL.md §3.1, §3.8).
// Before 0.7 a device read aloud (`_webacp/speak`, when it had an engine) and transcribed voice
// messages itself, telling the page the words (`_webacp/voice/transcript`, 0.1.4–0.6). From 0.7
// it has no speech: `speak` answers -32002, `speech.engine` is always null, no transcript comes;
// a recording is saved as a file and the agent is asked to transcribe it with local tools.
// From 0.10 speech is back, made on the computer (webacp DESIGN.md §18) once a language is
// installed (`speech.languages`): it reads aloud as text streams in (`_webacp/speech/say`,
// PCM pieces in `_webacp/speech/audio`) and transcribes voice messages again.
import type { DeviceInfo } from './types.ts';
import { atLeast } from './util.ts';

/** The first release without speech on the device. */
export const NO_DEVICE_SPEECH = '0.7.0';
/** The first release with speech on the device again (`_webacp/speech/*`, when a language is installed). */
export const DEVICE_SPEECH = '0.10.0';
/** The first release without the built-in goal loop (`_webacp/goals`, `proposals`, `proposals/answer`). */
export const NO_GOAL_LOOP = '0.8.0';
/** The first release with the goal loop. */
export const GOAL_LOOP = '0.3.0';

/** The computer's own voice for reading aloud: its engine's name, or null (none: 0.7 to 0.9, or no language installed). */
export function computerVoice(info: DeviceInfo | null | undefined): string | null {
	if (!info) return null;
	if (streamsSpeech(info)) return info.speech?.engine || 'webacp-speech';
	if (atLeast(info.version, NO_DEVICE_SPEECH)) return null;
	return info.speech?.engine ?? null;
}

/** The computer speaks with `_webacp/speech/say` (0.10+, a language installed), not `_webacp/speak`. */
export function streamsSpeech(info: DeviceInfo | null | undefined): boolean {
	return !!info && atLeast(info.version, DEVICE_SPEECH) && !!info.speech?.languages?.length;
}

/**
 * Whose voice reads replies: the person's choice where the computer has a voice; not chosen,
 * the computer's when it speaks with its own models (0.10+), else this browser's.
 */
export function readsAloudWith(info: DeviceInfo | null | undefined, choice: 'computer' | 'browser', chosen: boolean): 'computer' | 'browser' {
	if (!computerVoice(info)) return 'browser';
	return chosen ? choice : streamsSpeech(info) ? 'computer' : 'browser';
}

/**
 * Who turns a voice message into words:
 * - `agent`: the agent takes audio itself (`promptCapabilities.audio`);
 * - `device`: the computer transcribes it and sends the page the words (0.1.4 to 0.6, and 0.10+ with a language installed);
 * - `files`: nobody before the agent sees it: the device saves it and asks the agent to transcribe
 *   it with tools on the computer (0.7 to 0.9, 0.10+ without a language installed, and when the
 *   computer's transcription failed). Slow, and it
 *   may need permission to run (or install) a transcriber: no voice conversation on this.
 * Unknown device (not connected yet): `device` for the old ones is never assumed.
 */
export function voiceHearing(info: DeviceInfo | null | undefined, takesAudio: boolean): 'agent' | 'device' | 'files' {
	if (takesAudio) return 'agent';
	if (info && atLeast(info.version, '0.1.4') && !atLeast(info.version, NO_DEVICE_SPEECH)) return 'device';
	if (streamsSpeech(info)) return 'device';
	return 'files';
}

/** The device has the built-in goal loop (0.3 to 0.7). */
export function hasGoalLoop(info: DeviceInfo | null | undefined): boolean {
	return !!info?.workspace && atLeast(info.version, GOAL_LOOP) && !atLeast(info.version, NO_GOAL_LOOP);
}
