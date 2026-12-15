// The boundary between the Runtime and any agent protocol. The Runtime never
// imports an adapter; an adapter (WebACP, a mock, HTTP/SSE…) implements
// `Transport` and talks to the Runtime only through `TransportHost`.
import type { UIEvent } from './protocol.ts';

export type TransportStatus =
	| 'idle' // not started
	| 'unpaired' // needs credentials / pairing (adapter-specific UI)
	| 'connecting'
	| 'offline' // connected to the relay, but the agent's host is unreachable
	| 'starting' // starting the agent / session
	| 'ready' // accepts events
	| 'busy' // an agent turn is in progress
	| 'closed'; // permanently closed (see detail)

/** What the Runtime answers to a document or patch from the agent. `errors`
 * are short, agent-readable sentences so the agent can correct itself. */
export interface ApplyResult {
	ok: boolean;
	document?: string;
	revision?: number;
	errors?: string[];
	/** With ok: details that were repaired instead of rejecting (an ignored prop, a clamped
	 * number), one short sentence each; absent when there were none. */
	warnings?: string[];
}

export interface PermissionRequest {
	id: string;
	title: string;
	detail?: string;
	options: { id: string; label: string; kind: 'allow' | 'allow_always' | 'reject' }[];
}

export interface DocumentSnapshot {
	/** The document as it is now (current state folded in), or null. */
	document: unknown | null;
	revision: number;
	/** User-visible state (null when `document` is null because the id is unknown). */
	state: unknown;
}

export interface Snapshot extends DocumentSnapshot {
	/** Every live document, oldest first (absent from hosts that predate it). */
	documents?: { id: string; title?: string; revision: number }[];
}

/** Implemented by the Runtime / shell; called by the transport. */
export interface TransportHost {
	applyDocument(doc: unknown): ApplyResult;
	applyPatch(patch: unknown): ApplyResult;
	/** For the agent's `ui_get`. With an id: that document (`document` null when unknown).
	 * Without: the most recently touched document (null when none), plus the list of all. */
	snapshot(documentId?: string): Snapshot;
	/** Protocol + component reference text, for the agent. */
	guide(): string;
	onStatus(status: TransportStatus, detail?: string): void;
	/** Streamed agent text. */
	onText(text: string, kind: 'message' | 'thought'): void;
	/** What the agent is doing (a tool call title…); null when it stops. */
	onActivity(label: string | null): void;
	/** Resolves with the chosen option id, or null when dismissed / cancelled. */
	requestPermission(request: PermissionRequest): Promise<string | null>;
	dismissPermission(id: string): void;
	onError(message: string): void;
}

export interface Transport {
	start(host: TransportHost): void;
	stop(): void;
	/** A semantic UI event (or user message) for the agent; queued while busy or
	 * still connecting. Returns false when the event was not taken (e.g. `unpaired`,
	 * `closed`); the reason is reported through `onStatus` / `onError`. */
	send(event: UIEvent): boolean;
	/** Cancel the agent's current turn. */
	cancel(): void;
}
