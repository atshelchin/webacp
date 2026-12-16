// The agent-facing instructions (./instructions.ts) are a chunk: loaded when a conversation
// registers the page's tools (`hub.registration()`), which every session start awaits.
import { loadOnce } from '../load-once.ts';

export const loadInstructions = loadOnce(() => import('./instructions.ts'));
export const instructionsNow = loadInstructions.now;
