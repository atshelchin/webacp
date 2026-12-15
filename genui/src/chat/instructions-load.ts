// The agent-facing instructions (./instructions.ts) are a chunk: loaded when a conversation
// registers the page's tools (`hub.registration()`), which every session start awaits.
type Instructions = typeof import('./instructions.ts');

let mod: Instructions | null = null;
let loading: Promise<Instructions> | null = null;

export const instructionsNow = (): Instructions | null => mod;

export function loadInstructions(): Promise<Instructions> {
	loading ??= import('./instructions.ts').then(
		(m) => (mod = m),
		(e) => {
			loading = null;
			throw e;
		},
	);
	return loading;
}
