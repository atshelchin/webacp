// Prompts and what streams back: sending a message (or queueing it while the
// agent works), the prompt's content blocks, stopping a turn, and the
// agent's `session/update`s turned into the transcript's items.

import { get } from 'svelte/store';
import { lang, ui } from '../../i18n.ts';
import {
	dataOf,
	formatUploadedAttachmentPrompt,
	isExtractableDocument,
	MAX_BINARY_BYTES,
	MAX_KEPT_BINARY_BYTES,
	type Attachment,
	type UploadExtractedInfo
} from '../files/files.ts';
import { placedInMessage } from '../render/blocks.ts';
import type { Recording } from '../voice/voice.ts';
import type { Item, Queued, WaitingItem } from './types.ts';
import { ChatPart, message, nextId, sleep, saveJson } from './util.ts';

export class Turns extends ChatPart {
	/** Send a message (with attachments or a voice recording), starting a
	 * session first if there is none. While the agent is busy it waits in
	 * `queued` and goes out when the turn ends. */
	async send(text: string, attachments: Attachment[] = [], recording?: Recording) {
		const chat = this.chat;
		text = text.trim();
		if (!text && !attachments.length && !recording) return;
		if (text) this.#rememberPrompt(text);
		chat.usedAt = Date.now();
		// (Being taken back after a drop: sent now it would start a new session, without the conversation so far.)
		if (chat.busy || chat.lost) {
			chat.queued.push({ id: nextId(), text, attachments, recording });
			return;
		}
		// Made ready in the background and maybe not done yet: \`#turn\` waits
		// for that start (one agent change at a time) and sends at once.
		chat.warming = false;
		await this.#turn([{ id: 0, text, attachments, recording }]);
	}

	/** One prompt turn for one or more messages (several when they queued up). */
	async #turn(messages: Queued[]) {
		const chat = this.chat;
		chat.speech.beginTurn(messages);
		const pushedUsers: Extract<Item, { kind: 'user' }>[] = [];
		for (const m of messages) {
			const item: Extract<Item, { kind: 'user' }> = {
				kind: 'user',
				id: nextId(),
				text: m.text,
				attachments: m.attachments.map((a) => ({
					name: a.name,
					kind: a.kind,
					mime: a.mime,
					size: a.size,
					src: a.dataUrl,
					pasted: a.pasted ? a.text : undefined,
					text: !a.pasted && a.kind === 'text' ? a.text : undefined,
					url: a.blobUrl,
					...(a.base64 && a.size <= MAX_KEPT_BINARY_BYTES ? { data: a.base64 } : {})
				})),
				// The recording itself is kept with the conversation (short ones), so it plays after a reload.
				audio: m.recording ? { url: m.recording.url, seconds: m.recording.seconds, ...(m.recording.data.length < 2_000_000 ? { data: m.recording.data, mime: m.recording.mime } : {}) } : undefined
			};
			chat.items.push(item);
			pushedUsers.push(item);
		}
		chat.busy = true;
		chat.offerResume = false;
		try {
			// Voice messages heard in this browser go as words; the rest as audio, for the computer to hear.
			for (const m of messages) {
				if (!m.recording || m.heard !== undefined) continue;
				const words = await chat.speech.hear(m.recording);
				if (words === null) continue;
				m.heard = words;
				const item = chat.items.findLast((i) => i.kind === 'user' && i.audio?.url === m.recording!.url);
				if (item?.kind === 'user' && words) item.text = words;
			}
			// A voice message for a device too old to pass it on: update it first.
			if (messages.some((m) => m.recording && m.heard === undefined) && !chat.takesVoice && !(await chat.ensureDevice('0.1.1', 'Voice messages'))) return;
			// A conversation brought back after a reload: reopen its session.
			// webacp being updated on the computer (it restarts): wait for it.
			for (let i = 0; i < 300 && chat.updating; i++) await sleep(200);
			// No session yet, or its agent exited (the channel takes a new one).
			await chat.lifecycle.exclusive(async () => {
				if (chat.phase === 'idle' && chat.restored) {
					const restored = chat.restored;
					chat.restored = null;
					// A recorded conversation with another agent chosen, or that its
					// agent cannot reopen (another computer…): a new session goes on
					// from it, and the device hands it the conversation so far.
					// (Or one to go on bare: that is a new session too.)
					const reopened = restored.record && (restored.agent !== chat.agentId || restored.bare) ? false : await chat.lifecycle.reopen(restored);
					if (!reopened && restored.record) {
						chat.continues = restored.sessionId;
						chat.bare = !!restored.bare;
					}
				}
				if (chat.phase === 'idle') await chat.lifecycle.startSession();
			});
			const hasBinary = messages.some((m) => m.attachments.some((a) => a.kind === 'other' && Boolean(a.base64)));
			const uploaded = hasBinary ? await this.#prepareBinaryAttachments(messages, pushedUsers) : undefined;
			const first = messages[0];
			chat.conversations.remember(first.text || first.heard || (first.recording ? 'Voice message' : first.attachments.map((a) => a.name).join(', ')));
			const prompt = messages.flatMap((m) => this.#prompt(m.text, m.attachments, m.recording, m.heard, uploaded));
			let result;
			try {
				result = await chat.conn!.request('session/prompt', { sessionId: chat.sessionId, prompt });
			} catch (error) {
				// The agent went away under us (webacp restarted or updated on the
				// computer): reopen the same session and send it again, once.
				if (!/No agent is running/.test(message(error))) throw error;
				const restored = { sessionId: chat.sessionId, agent: chat.agentId, cwd: chat.cwd };
				chat.phase = 'idle';
				chat.sessionId = '';
				await chat.lifecycle.exclusive(async () => {
					await chat.lifecycle.reopen(restored);
					if (chat.phase === 'idle') await chat.lifecycle.startSession();
				});
				result = await chat.conn!.request('session/prompt', { sessionId: chat.sessionId, prompt });
			}
			if (result.stopReason === 'cancelled') chat.notice(ui(get(lang)).notices.stopped, 'info');
			else if (result.stopReason !== 'end_turn') chat.notice(ui(get(lang)).notices.stoppedReason(result.stopReason), 'info');
		} catch (error) {
			// A dropped connection is not the person's problem: it reconnects
			// and takes the agent back, with what it wrote meanwhile.
			if (!(chat.reconnecting && /Connection closed/.test(message(error)))) chat.notice(message(error), 'error');
		} finally {
			this.closeThought();
			chat.speech.speakStream(true);
			chat.busy = false;
		}
		await this.settled();
	}

	/** The agent is free: what waited for that. */
	async settled() {
		const chat = this.chat;
		if (chat.inAppFolder) chat.loadLoop();
		if (chat.config.hasPending && chat.phase === 'ready') await chat.config.applyPendingOptions();
		if (chat.queued.length && chat.status === 'online') {
			const next = chat.queued;
			chat.queued = [];
			await this.#turn(next);
		}
	}

	/** The turn found running after a dropped connection (§3.13): its answer went with the old connection, its end
	 * is told by `_webacp/turn_ended`. Null: the agent is free. */
	#joined: number | null = null;

	joined(turn: unknown) {
		this.#joined = typeof turn === 'number' ? turn : null;
		this.chat.busy = this.#joined !== null;
		if (this.#joined === null) this.closeThought();
	}

	turnEnded(params: any) {
		const chat = this.chat;
		if (this.#joined === null || params?.turn !== this.#joined) return; // one of this connection's own: its answer comes
		this.#joined = null;
		this.closeThought();
		chat.speech.speakStream(true);
		chat.busy = false;
		if (params.error) chat.notice(String(params.error.message ?? params.error), 'error');
		else if (params.stopReason === 'cancelled') chat.notice(ui(get(lang)).notices.stopped, 'info');
		else if (params.stopReason && params.stopReason !== 'end_turn') chat.notice(ui(get(lang)).notices.stoppedReason(params.stopReason), 'info');
		void this.settled();
	}

	/** Send a waiting message now: stop the agent's turn; the queue follows at once. */
	sendNow(id: number) {
		const chat = this.chat;
		const at = chat.queued.findIndex((q) => q.id === id);
		if (at > 0) chat.queued.unshift(...chat.queued.splice(at, 1));
		this.cancel();
	}

	unqueue(id: number) {
		this.chat.queued = this.chat.queued.filter((q) => q.id !== id);
	}

	/** A widget's `webacp.reply(text)`: the person's next message. */
	sendFromWidget(title: string, text: string) {
		this.send(`${text}\n\n(sent from the "${title}" widget)`);
	}

	#rememberPrompt(text: string) {
		const prompts = this.chat.prompts.filter((p) => p !== text);
		prompts.push(text);
		this.chat.prompts = prompts.slice(-100);
		saveJson('webacp.prompts', this.chat.prompts);
	}

	async #prepareBinaryAttachments(messages: Queued[], pushedUsers: Extract<Item, { kind: 'user' }>[]) {
		const chat = this.chat;
		const results = new Map<
			Attachment,
			{ savedPath?: string; workspaceB64Path?: string; extracted?: UploadExtractedInfo; error?: string }
		>();
		if (!chat.conn) return results;
		for (let mi = 0; mi < messages.length; mi++) {
			const msg = messages[mi];
			const userItem = pushedUsers[mi];
			for (let ai = 0; ai < msg.attachments.length; ai++) {
				const a = msg.attachments[ai];
				if (a.kind !== 'other') continue;
				if (a.workspacePath) {
					let extracted: UploadExtractedInfo | undefined;
					if (isExtractableDocument(a.mime, a.name)) {
						try {
							const doc = await chat.files.extractDocument({ path: a.workspacePath });
							extracted = {
								format: doc.format,
								pageCount: doc.pageCount,
								sheets: doc.sheets?.map((s) => ({ name: s.name, totalRows: s.totalRows, totalCols: s.totalCols })),
								markdown: doc.markdown,
								truncated: doc.truncated,
								emptyTextLayer: doc.emptyTextLayer,
								hint: doc.hint
							};
						} catch {
							// Agent can still read the file directly at workspacePath.
						}
					}
					results.set(a, { savedPath: a.workspacePath, extracted });
					if (userItem?.attachments?.[ai]) {
						userItem.attachments[ai].path = a.workspacePath;
						chat.keeping?.scheduleSave?.();
					}
					continue;
				}
				if (!a.base64) continue;
				try {
					const saved = await chat.conn.request<{
						path: string;
						name: string;
						mime: string;
						size: number;
						extracted?: UploadExtractedInfo;
					}>('_webacp/file/upload', {
						name: a.name,
						mime: a.mime,
						base64: a.base64
					});
					results.set(a, { savedPath: saved.path, extracted: saved.extracted });
					if (userItem?.attachments?.[ai]) {
						userItem.attachments[ai].path = saved.path;
						chat.keeping?.scheduleSave?.();
					}
				} catch (error) {
					const unsupported = (error as any)?.code === -32601 || /Unknown webacp method/i.test(message(error));
					if (unsupported && a.base64.length <= 200_000) {
						try {
							const ws = await chat.conn.request<{ path: string }>('_webacp/workspace', {}).catch(() => null);
							const clean = a.name.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '') || 'attachment.bin';
							const rel = `uploads/${Date.now()}-${clean}.b64`;
							await chat.conn.request('_webacp/workspace/write', { path: rel, content: a.base64 });
							results.set(a, { workspaceB64Path: ws?.path ? `${ws.path}/${rel}` : rel });
							continue;
						} catch {
							// Fall through to embedded resource / fallback note.
						}
					}
					if (!unsupported) results.set(a, { error: message(error) });
				}
			}
		}
		return results;
	}

	/** The prompt's content blocks, as far as the agent takes them. */
	#prompt(
		text: string,
		attachments: Attachment[],
		recording?: Recording,
		heard?: string,
		uploaded?: Map<
			Attachment,
			{ savedPath?: string; workspaceB64Path?: string; extracted?: UploadExtractedInfo; error?: string }
		>
	) {
		const chat = this.chat;
		const blocks: any[] = [];
		if (recording && chat.voiceMode) {
			// The page's own words, marked as such (docs/PROTOCOL.md §3.4): the
			// device does not take them for the person's, and the context
			// inspector shows them as this app's.
			blocks.push({
				type: 'text',
				text: '(Voice conversation: your reply will be read aloud. Answer in short, natural spoken sentences in the language the person speaks; no tables, code or long lists unless they ask, and offer to put details in the chat instead.)',
				_meta: { webacp: { context: true } }
			});
		}
		if (recording && heard !== undefined) {
			blocks.push({
				type: 'text',
				text: heard
					? `(A voice message, as speech recognition ${chat.speech.deviceVoice() ? 'on this computer' : 'in the browser'} heard it; a word may be misheard:)\n${heard}`
					: '(The person sent a voice message, but no words could be made out of it.)'
			});
		} else if (recording) {
			// The device saves it as a file for an agent that does not take audio.
			blocks.push({ type: 'audio', mimeType: recording.mime, data: recording.data });
		}
		if (text) blocks.push({ type: 'text', text });
		for (const a of attachments) {
			if (a.pasted) {
				blocks.push({ type: 'text', text: a.text ?? '' }); // part of the message itself
			} else if (a.kind === 'image' && a.dataUrl && chat.promptCaps.image) {
				blocks.push({ type: 'image', mimeType: a.mime, data: dataOf(a.dataUrl) });
			} else if (a.kind === 'image') {
				blocks.push({ type: 'text', text: `(The person attached the image ${a.name}, but ${chat.agentName || 'this agent'} does not take images.)` });
			} else if (a.kind === 'text' && chat.promptCaps.embeddedContext) {
				blocks.push({ type: 'resource', resource: { uri: `attachment:///${encodeURIComponent(a.name)}`, mimeType: a.mime || 'text/plain', text: a.text ?? '' } });
			} else if (a.kind === 'text') {
				blocks.push({ type: 'text', text: `Attached file ${a.name}:\n\n${a.text ?? ''}` });
			} else {
				const info = uploaded?.get(a);
				const mime = a.mime || 'application/octet-stream';
				if (info?.savedPath) {
					blocks.push({
						type: 'text',
						text: formatUploadedAttachmentPrompt(a.name, mime, a.size, info.savedPath, info.extracted)
					});
				} else if (info?.workspaceB64Path) {
					blocks.push({
						type: 'text',
						text: `[Attached file ${a.name} (${mime}, ${a.size} bytes), saved as base64 at ${info.workspaceB64Path}; decode with base64 -d to read it]`
					});
					if (chat.promptCaps.embeddedContext && a.base64) {
						blocks.push({ type: 'resource', resource: { uri: `attachment:///${encodeURIComponent(a.name)}`, mimeType: mime, blob: a.base64 } });
					}
				} else if (a.base64 && chat.promptCaps.embeddedContext) {
					blocks.push({ type: 'resource', resource: { uri: `attachment:///${encodeURIComponent(a.name)}`, mimeType: mime, blob: a.base64 } });
				} else if (!a.base64 && a.size > MAX_BINARY_BYTES) {
					blocks.push({
						type: 'text',
						text: `(Attached ${a.name}: ${mime}, ${a.size} bytes — exceeds the ${Math.round(MAX_BINARY_BYTES / 1024 / 1024)} MB browser upload limit; place it in the workspace folder to read directly.)`
					});
				} else if (info?.error) {
					blocks.push({ type: 'text', text: `(Attached ${a.name}: ${mime}, ${a.size} bytes — could not save to this computer: ${info.error})` });
				} else {
					blocks.push({ type: 'text', text: `(Attached ${a.name}: ${mime}, ${a.size} bytes, not readable as text or image.)` });
				}
			}
		}
		return blocks;
	}

	cancel() {
		this.chat.speech.stopReply();
		if (this.chat.sessionId) this.chat.conn?.notify('session/cancel', { sessionId: this.chat.sessionId });
		this.chat.permissions.drop();
	}

	// ---- Transcript --------------------------------------------------------------
	onUpdate(u: any) {
		const chat = this.chat;
		if (chat.replay === 'hide') return;
		const text = u.content?.type === 'text' ? u.content.text : '';
		if (u.content?.type === 'image' && (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'user_message_chunk')) {
			this.closeThought();
			chat.items.push({ kind: 'image', id: nextId(), src: `data:${u.content.mimeType};base64,${u.content.data}`, from: u.sessionUpdate === 'user_message_chunk' ? 'user' : 'agent' });
			return;
		}
		switch (u.sessionUpdate) {
			case 'user_message_chunk': // a replay (session/load)
				return this.#append('user', text);
			case 'agent_message_chunk':
				this.#append('agent', text);
				chat.speech.speakStream();
				return;
			case 'agent_thought_chunk':
				return this.#append('thought', text);
			case 'tool_call': {
				this.closeThought();
				const existing = this.tool(u.toolCallId);
				const fields = { title: u.title ?? 'Tool', status: u.status ?? 'pending', toolKind: u.kind, content: u.content ?? [], rawInput: u.rawInput };
				if (existing) {
					Object.assign(existing, fields);
					this.#saveTool();
				} else {
					if (chat.replay === 'show') this.#rebuildFigure(u);
					chat.items.push({ kind: 'tool', id: nextId(), callId: u.toolCallId, ...fields });
				}
				return;
			}
			case 'tool_call_update': {
				const item = this.tool(u.toolCallId);
				if (!item) return;
				if (u.title) item.title = u.title;
				if (u.status) item.status = u.status;
				if (u.kind) item.toolKind = u.kind;
				if (u.content) item.content = u.content;
				if (u.rawInput) item.rawInput = u.rawInput;
				this.#saveTool();
				return;
			}
			case 'plan': {
				this.closeThought();
				const plan = chat.items.at(-1);
				if (plan?.kind === 'plan') plan.entries = u.entries;
				else chat.items.push({ kind: 'plan', id: nextId(), entries: u.entries });
				return;
			}
			case 'current_mode_update':
				chat.config.onModeUpdate(u.currentModeId);
				return;
			case 'config_option_update':
				chat.config.takeOptions(u.configOptions);
				return;
		}
	}

	/** In a replay without a kept transcript: the page's figures come back
	 * from the tool calls that made them. */
	#rebuildFigure(u: any) {
		const chat = this.chat;
		const input = u.rawInput ?? {};
		const title = String(u.title ?? '');
		if (/show_widget/.test(title) && typeof input.html === 'string') queueMicrotask(() => chat.widget(String(input.title ?? 'Widget'), input.html));
		else if (/show_graph/.test(title) && Array.isArray(input.functions)) queueMicrotask(() => chat.graph(input));
		else if (/show_chart/.test(title) && Array.isArray(input.series)) queueMicrotask(() => chat.chart(input));
	}

	// Keeping watches only the last row. A tool can finish out of order.
	#saveTool() {
		if (this.chat.sessionId && !this.chat.replay) this.chat.keeping.scheduleSave();
	}

	// Transcripts append rows or replace the array on restore. Index the
	// rows as read from the array, so we update Svelte's proxies. Parked
	// transcripts can be restored and discarded ones can be collected.
	#indexes = new WeakMap<Item[], {
		size: number;
		tools: Map<string, Extract<Item, { kind: 'tool' }>>;
		figures: Map<string, Extract<Item, { kind: 'widget' | 'graph' | 'chart' }>>;
		placed: Set<string>;
		tail?: Extract<Item, { kind: 'agent' }>;
		cards: WaitingItem[];
		thought?: Extract<Item, { kind: 'thought' }>;
	}>();

	#index() {
		const items = this.chat.items;
		let index = this.#indexes.get(items);
		if (!index || index.size > items.length) {
			index = { size: 0, tools: new Map(), figures: new Map(), placed: new Set(), cards: [] };
			this.#indexes.set(items, index);
		}
		while (index.size < items.length) {
			const row = items[index.size++];
			const { kind } = row;
			// Only the last reply can still grow. Once another row arrives its figure ids are final.
			if (index.tail) for (const id of placedInMessage(index.tail)) index.placed.add(id);
			index.tail = kind === 'agent' ? row : undefined;
			if (kind === 'tool') index.tools.set(row.callId, row);
			else if (kind === 'thought') index.thought = row;
			else if (kind === 'permission' || kind === 'device' || kind === 'form') index.cards.push(row);
			else if (kind === 'widget' || kind === 'graph' || kind === 'chart') {
				// Preserve the first figure for an id, even in an old transcript with duplicates.
				if (row.figure !== undefined && !index.figures.has(row.figure)) index.figures.set(row.figure, row);
			}
		}
		return index;
	}

	/** A continuation keeps the transcript and its figures, but tool ids belong to one session. */
	startSegment() {
		this.#index().tools.clear();
	}

	/** `rows` in place of the transcript's, in the same session (`record`: what of it was just read): the tool ids
	 * of earlier sessions stay closed. */
	replaceRows(rows: Item[], record: Item[]) {
		const open = new Set(this.#index().tools.keys());
		for (const row of record) if (row.kind === 'tool') open.add(row.callId);
		this.chat.items = rows;
		const { tools } = this.#index();
		for (const id of [...tools.keys()]) if (!open.has(id)) tools.delete(id);
	}

	tool(callId: string) {
		return this.#index().tools.get(callId);
	}

	figure(id: string) {
		return this.#index().figures.get(id);
	}

	get placedFigures() {
		const { placed, tail } = this.#index();
		const ids = new Set(placed);
		if (tail) for (const id of placedInMessage(tail)) ids.add(id);
		return ids;
	}

	get waitingCards() {
		return this.#index().cards.filter((i) => i.kind === 'permission' ? !i.answer : i.kind === 'form' ? i.values === undefined : !i.outcome);
	}

	#append(kind: 'user' | 'agent' | 'thought', text: string) {
		if (!text) return;
		const last = this.chat.items.at(-1);
		if (last?.kind === kind) {
			last.text += text;
			return;
		}
		this.closeThought();
		this.chat.items.push(kind === 'thought' ? { kind, id: nextId(), text, started: Date.now() } : { kind, id: nextId(), text });
	}

	closeThought() {
		const last = this.#index().thought;
		if (last && !last.ended) last.ended = Date.now();
	}
}
