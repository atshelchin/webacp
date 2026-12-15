// Loads the voice chunk (./voice-kit.ts) once; `voiceKitNow()` is it when it is there.
type VoiceKit = typeof import('./voice-kit.ts');

let kit: VoiceKit | null = null;
let loading: Promise<VoiceKit> | null = null;

export const voiceKitNow = (): VoiceKit | null => kit;

/** Loads the voice chunk (once; again after a failure). */
export function loadVoiceKit(): Promise<VoiceKit> {
	loading ??= import('./voice-kit.ts').then(
		(m) => (kit = m),
		(e) => {
			loading = null;
			throw e;
		},
	);
	return loading;
}
