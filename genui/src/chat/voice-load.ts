// Loads the voice chunk (./voice-kit.ts) once; `voiceKitNow()` is it when it is there.
import { loadOnce } from '../load-once.ts';

export const loadVoiceKit = loadOnce(() => import('./voice-kit.ts'));
export const voiceKitNow = loadVoiceKit.now;
