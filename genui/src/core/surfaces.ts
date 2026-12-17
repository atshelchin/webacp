// Many live GenUI documents at once, one per UI block of a conversation. Each
// document gets its own runtime (store, renderer, pending state) from
// createRuntime; this module only routes agent input by document id, fans out
// status and runtime state, and keeps the number of live documents bounded.
import { applyDelta, applySetStates, capped, stateDelta } from './delta.ts';
import { EVENT_NAME_RE, ID_RE, type Json, type JsonObject, LABEL_MAX, type UIEvent, isPlainObject, validateDocument, validatePatch } from './protocol.ts';
import { getComponent } from './registry.ts';
import { type Capability, type Runtime, type RuntimeHost, type RuntimeOptions, checkRuntimeState, createRuntime, runtimeGuide } from './runtime.ts';
import type { ApplyResult, DocumentSnapshot, Snapshot, Transport, TransportStatus } from './transport.ts';

export interface SurfacesOptions {
	/** Called when a document with a new id arrives: return the element to render it into (the chat thread creates a block and returns its body). */
	mount(id: string, title?: string): HTMLElement;
	/** Called after a surface is removed, evicted or cleared so the owner can drop (or freeze) its block. */
	unmount?(id: string): void;
	transport?: Transport;
	capabilities?: Record<string, Capability>;
	allowedOrigins?: string[];
	/** false: sandboxed widgets never run (RuntimeOptions.widgets). */
	widgets?: boolean;
	/** App API bridge (`RuntimeOptions.api`). */
	api?: RuntimeOptions['api'];
	confirm?(message: string): Promise<boolean>;
	onToast?(text: string, tone: string): void;
	onError?(message: string): void;
	/** `speak` and `copy` actions (RuntimeOptions.speak / copy). */
	speak?: RuntimeOptions['speak'];
	copy?: RuntimeOptions['copy'];
	/** That document or its state changed (debounced per document). */
	onChange?(id: string): void;
	/** A `dispatch` action's event was accepted by the transport (see RuntimeOptions.onDispatch). */
	onDispatch?(event: UIEvent): void;
	/** Live documents at most (default 50). A new one beyond it evicts the least recently
	 * used surface that is not waiting for the agent (unmount is called); when every one
	 * is waiting, the new document is refused with an error. */
	maxSurfaces?: number;
}

export interface Surfaces {
	/** applyDocument routes by document.id (new id → new surface, known id → replaced in
	 * place); applyPatch by patch.document; snapshot(id?) answers `ui_get`. */
	host: RuntimeHost;
	/** An event for the agent. With `documentId` it comes from that document (its id,
	 * revision and state, and it shows pending there); without, from no document (an inline
	 * block in a message, which cannot be patched: `label` says what the person did). */
	send(name: string, payload?: Json, documentId?: string, label?: string): boolean;
	/** Forward every transport status: each surface gets it, except that `busy` only
	 * reaches the surfaces whose events are part of that agent turn. */
	setStatus(status: TransportStatus, detail?: string): void;
	/** `$<key>` for every current and future surface (see Runtime.setRuntimeState). */
	setRuntimeState(key: string, value: Json): void;
	/** Live document ids, oldest first. */
	ids(): string[];
	snapshotOf(id: string): DocumentSnapshot | null;
	/** Re-creates surfaces from saved documents, validated like agent input; invalid
	 * ones are skipped and reported through onError. */
	restore(documents: unknown[]): void;
	remove(id: string): void;
	/** Removes every surface (the conversation was switched). */
	clear(): void;
	destroy(): void;
	/** This event (sent by a block: it carries `delta` when the agent already knew the
	 * block's state) went into a prompt: what the agent knows of the block follows it.
	 * Idempotent. Events that never reach the agent must not be passed here. */
	delivered(event: UIEvent): void;
}

interface Surface {
	id: string;
	runtime: Runtime;
	/** Last use (agent input or the person's event), for snapshot() and eviction. */
	used: number;
	/** Events accepted by the transport, not yet part of an agent turn. */
	queued: boolean;
	/** Its events went into the current agent turn. */
	inTurn: boolean;
}

export function createSurfaces(o: SurfacesOptions): Surfaces {
	const onError = o.onError ?? ((m: string) => console.error('[genui]', m));
	const max = Math.max(1, o.maxSurfaces ?? 50);
	const surfaces = new Map<string, Surface>();
	const runtimeState = new Map<string, Json>();
	/** Per document, the state the agent knows: from its renders, its patches' setState
	 * operations and the events delivered to it (the rules src/chat/record.ts folds by).
	 * Absent: unknown (restored from a saved copy), so the next event sends all of it. */
	const seen = new Map<string, JsonObject>();
	let status: TransportStatus = 'idle';
	let clock = 0;
	let destroyed = false;

	const listed = () => [...surfaces.keys()].map((id) => `"${id}"`).join(', ') || 'none';
	const waiting = (s: Surface) => s.queued || (s.inTurn && status === 'busy');

	function create(id: string, title: string | undefined): Surface | string {
		if (surfaces.size >= max) {
			const idle = [...surfaces.values()].filter((s) => !waiting(s)).sort((a, b) => a.used - b.used)[0];
			if (!idle) return `this conversation already has ${max} live documents and all of them wait for you; patch one of them instead`;
			drop(idle.id);
		}
		const surface: Surface = { id, runtime: null as unknown as Runtime, used: ++clock, queued: false, inTurn: false };
		const transport: Transport | undefined = o.transport && {
			start() {},
			stop() {},
			cancel: () => o.transport!.cancel(),
			send(event) {
				// Marked before: a transport may start the turn (status busy) synchronously.
				const before = surface.queued;
				surface.queued = true;
				surface.used = ++clock;
				const known = seen.get(id);
				if (known && isPlainObject(event.state)) event.delta = stateDelta(known, event.state as JsonObject);
				const ok = o.transport!.send(event) !== false;
				if (!ok) surface.queued = before;
				return ok;
			},
		};
		surface.runtime = createRuntime({
			mount: o.mount(id, title),
			transport,
			capabilities: o.capabilities,
			allowedOrigins: o.allowedOrigins,
			widgets: o.widgets,
			api: o.api,
			confirm: o.confirm,
			onToast: o.onToast,
			onError,
			speak: o.speak,
			copy: o.copy,
			onChange: o.onChange && (() => o.onChange?.(id)),
			onDispatch: o.onDispatch && ((e) => o.onDispatch?.(e)),
		});
		for (const [key, value] of runtimeState) surface.runtime.setRuntimeState(key, value);
		surface.runtime.setStatus(status === 'busy' ? 'ready' : status);
		surfaces.set(id, surface);
		return surface;
	}

	function drop(id: string): void {
		const s = surfaces.get(id);
		if (!s) return;
		surfaces.delete(id);
		seen.delete(id);
		s.runtime.destroy();
		o.unmount?.(id);
	}

	function applyDocument(doc: unknown): ApplyResult {
		if (destroyed) return { ok: false, errors: ['the conversation is closed'] };
		const id = isPlainObject(doc) ? doc.id : undefined;
		const known = typeof id === 'string' ? surfaces.get(id) : undefined;
		let result: ApplyResult;
		if (known) {
			known.used = ++clock;
			result = known.runtime.host.applyDocument(doc);
		} else {
			// Validated (leniently, as the runtime will) before a block is created for it.
			const v = validateDocument(doc, { lookup: getComponent, allowedOrigins: o.allowedOrigins, warnings: [] });
			if (!v.ok) return { ok: false, errors: v.errors };
			const s = create(v.value.id, v.value.title);
			if (typeof s === 'string') return { ok: false, errors: [s] };
			result = s.runtime.host.applyDocument(doc);
		}
		if (result.ok && isPlainObject(doc)) seen.set(doc.id as string, isPlainObject(doc.state) ? (doc.state as JsonObject) : {});
		return result;
	}

	function recent(): Surface | undefined {
		let last: Surface | undefined;
		for (const s of surfaces.values()) if (!last || s.used > last.used) last = s;
		return last;
	}

	const host: RuntimeHost = {
		applyDocument,
		applyPatch(patch) {
			if (destroyed) return { ok: false, errors: ['the conversation is closed'] };
			const v = validatePatch(patch);
			if (!v.ok) return { ok: false, errors: v.errors };
			const s = surfaces.get(v.value.document);
			if (!s) return { ok: false, errors: [`unknown document "${v.value.document}"; the documents in this conversation are: ${listed()}`] };
			s.used = ++clock;
			const result = s.runtime.host.applyPatch(patch);
			const known = seen.get(s.id);
			if (result.ok && known) seen.set(s.id, applySetStates(known, v.value));
			return result;
		},
		snapshot(documentId?: string): Snapshot {
			const documents = [...surfaces.values()].map((s) => s.runtime.host.snapshot().documents?.[0] ?? { id: s.id, revision: 0 });
			const s = documentId === undefined ? recent() : surfaces.get(documentId);
			if (!s) return { document: null, revision: 0, state: documentId === undefined ? {} : null, documents };
			const { document, revision, state } = s.runtime.host.snapshot();
			return { document, revision, state, documents };
		},
		guide: () => runtimeGuide(o.capabilities, { widgets: o.widgets }),
	};

	return {
		host,
		send(name, payload, documentId, label) {
			if (destroyed) return false;
			if (documentId !== undefined) {
				const s = surfaces.get(documentId);
				if (!s) return onError(`unknown document "${documentId}"`), false;
				return s.runtime.send(name, payload);
			}
			if (name !== '$message' && name !== '$start' && !EVENT_NAME_RE.test(name)) return onError(`invalid event name "${name}"`), false;
			if (!o.transport) return onError('No agent is connected.'), false;
			const event: UIEvent = { type: 'event', name, document: null, revision: 0 };
			if (label) event.label = label.slice(0, LABEL_MAX);
			if (payload !== undefined) event.payload = payload;
			try {
				return o.transport.send(event) !== false;
			} catch (e) {
				onError(`could not send "${name}": ${(e as Error).message}`);
				return false;
			}
		},
		setStatus(next) {
			status = next;
			for (const s of [...surfaces.values()]) {
				if (next === 'busy') {
					s.inTurn = s.queued;
					s.queued = false;
					if (s.inTurn) s.runtime.setStatus('busy');
				} else s.runtime.setStatus(next);
			}
		},
		setRuntimeState(key, value) {
			checkRuntimeState(key, value);
			runtimeState.set(key, value);
			for (const s of surfaces.values()) s.runtime.setRuntimeState(key, value);
		},
		ids: () => [...surfaces.keys()],
		snapshotOf(id) {
			const s = surfaces.get(id);
			if (!s) return null;
			const { document, revision, state } = s.runtime.host.snapshot();
			return { document, revision, state };
		},
		restore(documents) {
			for (const [i, doc] of documents.entries()) {
				if (destroyed) return;
				const id = isPlainObject(doc) && typeof doc.id === 'string' && ID_RE.test(doc.id) ? `"${doc.id}"` : `#${i + 1}`;
				const r = applyDocument(doc);
				if (!r.ok) onError(`saved document ${id} was skipped: ${r.errors?.join('; ')}`);
				// A saved copy: what the agent knows of it is unknown, its next event sends all.
				else if (r.document) seen.delete(r.document);
			}
		},
		remove: drop,
		clear() {
			for (const id of [...surfaces.keys()]) drop(id);
		},
		destroy() {
			if (destroyed) return;
			for (const id of [...surfaces.keys()]) drop(id);
			destroyed = true;
		},
		delivered(event) {
			const id = event.document;
			if (!id || !surfaces.has(id) || !isPlainObject(event.state)) return;
			const known = seen.get(id);
			// Sent whole (values too long for an event left out: the agent did not see them).
			if (event.delta === undefined) seen.set(id, capped(event.state as JsonObject).changed ?? {});
			else if (known && event.delta) seen.set(id, applyDelta(known, event.delta));
		},
	};
}
