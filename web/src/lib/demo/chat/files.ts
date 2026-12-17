// Folders and files on the computer, for a conversation: listing and making
// folders, sharing another one, the folder the agent works in, and opening
// a file the agent named (in the conversation, or in the file viewer).

import { get } from 'svelte/store';
import { lang, ui } from '../../i18n.ts';
import { RpcError } from '../../../../../clients/ts/rpc.ts';
import { fileLink, kindOf } from '../../files/link.ts';
import {
	attachmentPreviewKind,
	base64ToBytes,
	inferAttachmentMime,
	isExtractableDocument,
	MAX_BINARY_BYTES,
	safeBlobMime,
	type Attachment,
	type ExtractedDoc
} from '../files/files.ts';
import { withoutLine } from '../files/path.ts';
import type { FolderList, WorkspaceFileEntry } from './types.ts';
import { ChatPart, atLeast, message, nextId, saveJson } from './util.ts';

export class Files extends ChatPart {
	// ---- Folders ------------------------------------------------------------
	/** The subfolders of `path` (inside the shared folders), or the shared folders. */
	listFolders(path?: string | null): Promise<FolderList> {
		return this.chat.conn!.request('_webacp/folders', path ? { path } : {});
	}

	/** Folders anywhere on the computer, to pick one to share (0.1.4+).
	 * Without `path`: the places to start from (home, other disks). */
	browse(path?: string | null): Promise<{ path: string | null; parent: string | null; shared?: boolean; truncated?: boolean; folders: { name: string; path: string; shared: boolean; kind?: string }[] }> {
		return this.chat.conn!.request('_webacp/browse', path ? { path } : {});
	}

	async createFolder(parent: string, name: string): Promise<string> {
		const made = await this.chat.conn!.request('_webacp/folders/create', { parent, name });
		return made.path;
	}

	/** Share another folder of the computer (saved there). */
	async addRoot(path: string): Promise<string> {
		const result = await this.chat.conn!.request('_webacp/roots/add', { path });
		if (this.chat.info) this.chat.info.roots = result.roots;
		return result.added;
	}

	/** Work in `path`: a new conversation when one is going on elsewhere. */
	async useFolder(path: string) {
		const chat = this.chat;
		if (path === chat.cwd) return;
		localStorage.setItem(`webacp.cwd.${chat.device?.id ?? ''}`, path);
		// A conversation going on keeps its folder: the new folder is a new one.
		if (chat.items.length || chat.restored) {
			await chat.hub.newChat({ cwd: path });
			return;
		}
		await chat.lifecycle.unprepare();
		chat.cwd = path;
		chat.prepare();
	}

	rememberFolder(path: string) {
		this.chat.recentFolders = [path, ...this.chat.recentFolders.filter((f) => f !== path)].slice(0, 8);
		saveJson('webacp.folders', this.chat.recentFolders);
	}

	// ---- Files the agent names ------------------------------------------------
	/** Open a file the agent named (a link in its message): a small picture or
	 * text shown in the conversation, anything else in the file viewer (/f/:
	 * audio and video play and seek, PDFs show, the rest downloads). Read on
	 * the computer, inside the folders it shares; nothing outside them, and no
	 * file that holds secrets. */
	openFile(path: string) {
		const chat = this.chat;
		path = this.#onComputer(path);
		if (!chat.conn || chat.status !== 'online' || !chat.device) {
			chat.notice(ui(get(lang)).notices.offlineFile, 'info');
			return;
		}
		const failed = (error: unknown) => {
			if (error instanceof RpcError && error.code === -32601) chat.notice(ui(get(lang)).notices.updateForFiles, 'info');
			else chat.notice(message(error), 'error');
		};
		// Before 0.9 a device reads whole files only.
		if (!atLeast(chat.info?.version, '0.9.0')) return this.#openWhole(path).catch(failed);
		const device = chat.device.id;
		chat.conn
			.request<{ path: string; name: string; mime: string; size: number }>('_webacp/file/read', { path, offset: 0, length: 0 })
			.then((file) => {
				const mime = inferAttachmentMime(file.name, file.mime);
				const kind = kindOf(mime);
				const link = fileLink({ device, path: file.path, relay: chat.relay });
				// PDF and Office docs open in the unified side-by-side AttachmentPreview pane.
				if (isExtractableDocument(mime, file.name)) {
					const isPdf = attachmentPreviewKind(mime, file.name) === 'pdf';
					if (chat.previewDoc?.url?.startsWith('blob:')) URL.revokeObjectURL(chat.previewDoc.url);
					const doc = {
						name: file.name,
						mime,
						size: file.size,
						workspacePath: file.path,
						loading: isPdf && file.size <= MAX_BINARY_BYTES,
						error: ''
					};
					chat.previewDoc = doc;
					if (isPdf && file.size <= MAX_BINARY_BYTES) {
						void this.#loadPdfBlob(file.path, file.size, mime, file.name, doc);
					}
					return;
				}
				// Small pictures (SVG too, as a picture: no script runs in one) and text stay in the conversation.
				if ((kind === 'image' || kind === 'text' || mime === 'image/svg+xml') && file.size <= 2_000_000) return this.#openWhole(file.path, link);
				chat.items.push({ kind: 'viewer', id: nextId(), link, name: file.name, mime, size: file.size });
			})
			.catch(failed);
	}

	async #loadPdfBlob(
		path: string,
		size: number,
		mime: string,
		name: string,
		target: NonNullable<typeof this.chat.previewDoc>
	) {
		const chat = this.chat;
		try {
			const PART = 1 << 20;
			const parts: Uint8Array<ArrayBuffer>[] = [];
			for (let offset = 0; offset < size; ) {
				const part = await chat.conn!.request<{ base64?: string }>('_webacp/file/read', { path, offset, length: PART });
				const bytes = base64ToBytes(part.base64 ?? '');
				if (!bytes.length) break;
				parts.push(bytes);
				offset += bytes.length;
			}
			const url = URL.createObjectURL(new Blob(parts, { type: safeBlobMime(mime, name) }));
			if (chat.previewDoc === target) {
				chat.previewDoc = { ...target, url, loading: false };
			} else {
				URL.revokeObjectURL(url);
			}
		} catch (e) {
			if (chat.previewDoc === target) {
				chat.previewDoc = { ...target, loading: false, error: message(e) };
			}
		}
	}

	/** A path the agent wrote, as the computer reads it: a relative one from this conversation's folder (agents write
	 * `files/report.html`), without a line number after it. */
	#onComputer(path: string): string {
		const cwd = this.chat.cwd;
		const p = withoutLine(path.trim());
		if (!cwd || /^(\/|~|[A-Za-z]:[\\/]|\\\\)/.test(p)) return p;
		const sep = cwd.includes('\\') && !cwd.includes('/') ? '\\' : '/';
		return cwd.replace(/[\\/]+$/, '') + sep + p.replace(/^\.[\\/]/, '');
	}

	#fileChecks = new Map<string, Promise<boolean>>();
	#checking = 0;
	#waiting: (() => void)[] = [];

	/** Whether the computer would open `path` (a file in a folder it shares, not one with secrets): inline code that
	 * names one becomes a link then. Asked a few at a time, each path once; "no" is asked again after a while (the
	 * agent may name a file before it writes it). */
	fileExists(path: string): Promise<boolean> {
		const conn = this.chat.conn;
		if (!conn || this.chat.status !== 'online' || !atLeast(this.chat.info?.version, '0.9.0')) return Promise.resolve(false);
		const full = this.#onComputer(path);
		let known = this.#fileChecks.get(full);
		if (!known) {
			known = (async () => {
				while (this.#checking >= 4) await new Promise<void>((go) => this.#waiting.push(go));
				this.#checking++;
				try {
					await conn.request('_webacp/file/read', { path: full, offset: 0, length: 0 });
					return true;
				} catch {
					setTimeout(() => this.#fileChecks.delete(full), 10_000);
					return false;
				} finally {
					this.#checking--;
					this.#waiting.shift()?.();
				}
			})();
			this.#fileChecks.set(full, known);
		}
		return known;
	}

	/** A small file, read whole and shown here (a device before 0.9: any file, the rest downloaded). */
	async #openWhole(path: string, link?: string) {
		const chat = this.chat;
		const file = await chat.conn!.request<{ path: string; name: string; mime: string; size: number; text?: string; base64?: string }>('_webacp/file/read', {
			path,
			preview: true
		});
		if (file.mime.startsWith('image/') && file.base64) {
			chat.items.push({ kind: 'image', id: nextId(), src: `data:${file.mime};base64,${file.base64}`, from: 'agent' });
		} else if (file.text !== undefined) {
			chat.items.push({ kind: 'file', id: nextId(), name: file.name, mime: file.mime, size: file.size, text: file.text, link });
		} else if (file.base64) {
			const bytes = Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0));
			const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
			const a = document.createElement('a');
			a.href = url;
			a.download = file.name;
			a.click();
			setTimeout(() => URL.revokeObjectURL(url), 10_000);
		}
	}

	#listCache: { key: string; at: number; files: WorkspaceFileEntry[]; truncated: boolean } | null = null;
	#remoteAttId = 1;

	/** Bounded search of files inside the current workspace folder for `@` mentions. */
	async listWorkspaceFiles(query = ''): Promise<WorkspaceFileEntry[]> {
		const chat = this.chat;
		if (!chat.conn || chat.status !== 'online' || !chat.cwd) return [];
		const q = query.trim().toLowerCase();
		const cacheKey = `${chat.device?.id ?? ''}:${chat.cwd}`;
		const fresh = this.#listCache && this.#listCache.key === cacheKey && Date.now() - this.#listCache.at < 15_000;
		if (fresh && (!this.#listCache!.truncated || !q)) {
			return filterAndRankFiles(this.#listCache!.files, q, 30);
		}
		try {
			const res = await chat.conn.request<{ files?: WorkspaceFileEntry[]; truncated?: boolean }>('_webacp/file/list', {
				cwd: chat.cwd,
				query: q && fresh && this.#listCache?.truncated ? q : '',
				limit: q ? 30 : 60
			});
			const list = Array.isArray(res?.files) ? res.files : [];
			if (!q || !fresh) {
				this.#listCache = { key: cacheKey, at: Date.now(), files: list, truncated: !!res?.truncated };
			}
			return filterAndRankFiles(list, q, 30);
		} catch {
			return [];
		}
	}

	/** Call a zero-dependency Bun TypeScript endpoint in this app's `api/` folder (`_webacp/api`). */
	callAppApi(
		path: string,
		init?: { method?: string; query?: Record<string, string>; headers?: Record<string, string>; body?: unknown }
	): Promise<{ status: number; ok: boolean; headers: Record<string, string>; body: unknown }> {
		const chat = this.chat;
		if (!chat.conn || chat.status !== 'online') {
			return Promise.reject(new Error(ui(get(lang)).notices.offlineFile));
		}
		return chat.conn.request('_webacp/api', { path, ...(init ?? {}) });
	}

	/** Extract Markdown / spreadsheet tables / slides from a PDF or Office document via `webacp-cli`. */
	extractDocument(params: {
		path?: string;
		base64?: string;
		name?: string;
		pages?: string;
		sheet?: string;
		rows?: string;
		maxChars?: number;
	}): Promise<ExtractedDoc> {
		const chat = this.chat;
		if (!chat.conn || chat.status !== 'online') {
			return Promise.reject(new Error(ui(get(lang)).notices.offlineFile));
		}
		const req = params.path ? { ...params, path: this.#onComputer(params.path) } : params;
		return chat.conn.request<ExtractedDoc>('_webacp/file/extract', req);
	}

	/** Read a workspace file from the computer and convert it into a composer Attachment. */
	async attachWorkspaceFile(pathOrRel: string): Promise<Attachment> {
		const chat = this.chat;
		if (!chat.conn || chat.status !== 'online') throw new Error(ui(get(lang)).notices.offlineFile);
		const path = this.#onComputer(pathOrRel);
		const file = await chat.conn.request<{ path: string; name: string; mime: string; size: number; text?: string; base64?: string }>('_webacp/file/read', {
			path,
			preview: true
		});
		const id = -(this.#remoteAttId++);
		const name = file.name || path.split(/[\\/]/).pop() || pathOrRel;
		const mime = inferAttachmentMime(name, file.mime);
		const size = Number.isFinite(file.size) ? file.size : 0;
		const workspacePath = file.path || path;
		if (mime.startsWith('image/') && file.base64) {
			return { id, name, mime, size, kind: 'image', dataUrl: `data:${mime};base64,${file.base64}`, workspacePath };
		}
		if (file.text !== undefined) {
			return { id, name, mime, size, kind: 'text', text: file.text, workspacePath };
		}
		let blobUrl: string | undefined;
		if (typeof URL?.createObjectURL === 'function') {
			if (file.base64) {
				blobUrl = URL.createObjectURL(new Blob([base64ToBytes(file.base64)], { type: safeBlobMime(mime, name) }));
			} else if (attachmentPreviewKind(mime, name) === 'pdf' && size > 0 && size <= 8 * 1024 * 1024) {
				try {
					const PART = 1 << 20;
					const parts: Uint8Array<ArrayBuffer>[] = [];
					for (let offset = 0; offset < size; ) {
						const part = await chat.conn.request<{ base64?: string }>('_webacp/file/read', { path: workspacePath, offset, length: PART });
						const bytes = base64ToBytes(part.base64 ?? '');
						if (!bytes.length) break;
						parts.push(bytes);
						offset += bytes.length;
					}
					if (parts.length) {
						blobUrl = URL.createObjectURL(new Blob(parts, { type: safeBlobMime(mime, name) }));
					}
				} catch {
					// Extraction still works via workspacePath.
				}
			}
		}
		return {
			id,
			name,
			mime,
			size,
			kind: 'other',
			workspacePath,
			...(file.base64 !== undefined ? { base64: file.base64 } : {}),
			...(blobUrl ? { blobUrl } : {})
		};
	}
}

function filterAndRankFiles(files: WorkspaceFileEntry[], query: string, limit: number): WorkspaceFileEntry[] {
	const tokens = query ? query.split(/\s+/).filter(Boolean) : [];
	const filtered = tokens.length
		? files.filter((f) => {
				const rel = f.rel.toLowerCase();
				return tokens.every((tok) => rel.includes(tok));
			})
		: [...files];
	if (query) {
		filtered.sort((a, b) => {
			const ar = a.rel.toLowerCase();
			const br = b.rel.toLowerCase();
			const af = ar.split('/').pop() ?? ar;
			const bf = br.split('/').pop() ?? br;
			const tier = (f: string, r: string) => (f === query ? 0 : f.startsWith(query) ? 1 : f.includes(query) ? 2 : r.startsWith(query) ? 3 : 4);
			return tier(af, ar) - tier(bf, br) || ar.length - br.length || ar.localeCompare(br);
		});
	}
	return filtered.slice(0, limit);
}
