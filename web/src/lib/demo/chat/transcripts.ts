// Conversations kept in this browser (IndexedDB), as the page showed them:
// text, tool rows and the figures the page drew (widgets, graphs, forms),
// which an agent's replay (`session/load`) cannot bring back. Keyed by
// device and session.

import { indexedStore } from '../../indexed-store.ts';

const run = indexedStore('webacp-transcripts', 'transcripts'); // its own: 'webacp' holds the pairing keys

export type Transcript = { items: unknown[]; figures: number; saved: number };

export const key = (device: string, session: string) => `${device}:${session}`;

export const loadTranscript = (device: string, session: string) =>
	run<Transcript | undefined>('readonly', (s) => s.get(key(device, session))).catch(() => undefined);

export const saveTranscript = (device: string, session: string, transcript: Transcript) =>
	run('readwrite', (s) => s.put(transcript, key(device, session))).catch((e) => console.warn('could not keep the conversation', e));

export const dropTranscript = (device: string, session: string) => run('readwrite', (s) => s.delete(key(device, session))).catch(() => {});
