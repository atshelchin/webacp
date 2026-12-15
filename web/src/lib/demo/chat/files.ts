// Folders and files on the computer, for a conversation: listing and making
// folders, sharing another one, the folder the agent works in, and opening
// a file the agent named (in the conversation, or in the file viewer).

import { RpcError } from '../../../../../clients/ts/rpc.ts';
import { fileLink, kindOf } from '../../files/link.ts';
import { withoutLine } from '../render/markdown.ts';
import type { Chat } from './chat.svelte.ts';
import type { FolderList } from './types.ts';
import { atLeast, message, nextId } from './util.ts';

export class Files {
	readonly chat: Chat;

	constructor(chat: Chat) {
		this.chat = chat;
	}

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
		localStorage.setItem('webacp.folders', JSON.stringify(this.chat.recentFolders));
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
			chat.notice('Your computer is not connected, so the file cannot be opened.', 'info');
			return;
		}
		const failed = (error: unknown) => {
			if (error instanceof RpcError && error.code === -32601) chat.notice('Update webacp on your computer to open files.', 'info');
			else chat.notice(message(error), 'error');
		};
		// Before 0.9 a device reads whole files only.
		if (!atLeast(chat.info?.version, '0.9.0')) return this.#openWhole(path).catch(failed);
		const device = chat.device.id;
		chat.conn
			.request<{ path: string; name: string; mime: string; size: number }>('_webacp/file/read', { path, offset: 0, length: 0 })
			.then((file) => {
				const kind = kindOf(file.mime);
				const link = fileLink({ device, path: file.path, relay: chat.relay });
				// Small pictures (SVG too, as a picture: no script runs in one) and text stay in the conversation.
				if ((kind === 'image' || kind === 'text' || file.mime === 'image/svg+xml') && file.size <= 2_000_000) return this.#openWhole(file.path, link);
				chat.items.push({ kind: 'viewer', id: nextId(), link, name: file.name, mime: file.mime, size: file.size });
			})
			.catch(failed);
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
}
