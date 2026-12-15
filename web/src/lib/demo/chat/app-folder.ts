// This page's own folder on the computer, and the demo's goal loop in it
// (coach/): the goals and proposals the page reads there, and the person's
// answer on a proposal written back.

import { answered, goalOf, isOpen, proposalOf, sortProposals, type Goal, type Proposal } from '../coach/loop.ts';
import type { Chat } from './chat.svelte.ts';
import { atLeast, message } from './util.ts';

type Entry = { name: string; path: string; folder: boolean; size?: number; modified?: number };
type FolderFile = { name: string; text: string };
type Cached = { size: number; modified: number; text: string; expires: number };

// Conversations have separate sockets but update the same sidebar. A slower
// refresh in a background conversation must not replace a newer result.
class Loop {
	device?: string;
	workspace = '';
	run = 0;
	connection: Chat['conn'] = null;
	loading?: Promise<void>;
	cache = new Map<string, Cached>();
	answering = new Set<string>();
	truncated = false;
}
const loops = new WeakMap<Chat['s'], Loop>();

function context(chat: Chat) {
	const conn = chat.conn;
	const workspace = chat.info?.workspace;
	if (!conn || !workspace || chat.status !== 'online') return;
	const device = chat.device?.id;
	let loop = loops.get(chat.s);
	if (!loop || loop.device !== device || loop.workspace !== workspace) {
		loop = new Loop();
		loop.device = device;
		loop.workspace = workspace;
		loops.set(chat.s, loop);
		chat.goals = [];
		chat.proposals = [];
	}
	const current = () => loops.get(chat.s) === loop && conn === chat.conn && device === chat.device?.id &&
		workspace === chat.info?.workspace && chat.status === 'online';
	return { conn, loop, current };
}

export class AppFolder {
	readonly chat: Chat;

	constructor(chat: Chat) {
		this.chat = chat;
	}

	/** This page's own folder on the computer: where agents keep the app's
	 * data (docs/PROTOCOL.md §3.11). Made on first use. */
	async useAppFolder() {
		const chat = this.chat;
		const conn = chat.conn!;
		const made = await conn.request<{ path: string; created: boolean }>('_webacp/workspace');
		if (chat.conn !== conn) return;
		if (chat.info) chat.info.workspace = made.path;
		await chat.useFolder(made.path);
		if (chat.conn === conn) chat.conversations.loadRecorded();
	}

	/** Four readers per folder. Keep at most a million UTF-16 code units per folder between turns. */
	async #readFolder(folder: string, skip: string[], current: () => boolean, cache: Map<string, Cached>, next: Map<string, Cached>) {
		const conn = this.chat.conn!;
		const listed = await conn.request<{ entries: Entry[]; truncated?: boolean }>('_webacp/workspace/files', { path: folder })
			.catch(() => ({ entries: [], truncated: false }));
		const files = listed.entries.filter((e) => !e.folder && e.name.endsWith('.md') && !skip.includes(e.name.toUpperCase()));
		const read: FolderFile[] = [];
		let budget = 1_000_000;
		const reader = async () => {
			while (current()) {
				const file = files.pop();
				if (!file) return;
				const { name, path, modified, size } = file;
				const cached = cache.get(path);
				// Only a real read renews the deadline. This bounds staleness
				// for edits that preserve both size and modification time.
				const hit = cached && cached.modified === modified && cached.size === size && cached.expires > Date.now();
				const body = hit ? cached : await conn.request<Partial<Cached>>('_webacp/file/read', { path }).catch(() => null);
				if (typeof body?.text !== 'string') continue;
				const { text } = body;
				read.push({ name, text });
				if (typeof modified === 'number' && typeof size === 'number' && text.length <= budget &&
					(body.modified ?? modified) === modified && (body.size ?? size) === size) {
					next.set(path, hit ? cached : { modified, size, text, expires: Date.now() + 60_000 });
					budget -= text.length;
				}
			}
		};
		await Promise.all(Array.from({ length: 4 }, reader));
		return { read: read.sort((a, b) => a.name.localeCompare(b.name)), truncated: listed.truncated };
	}

	/** The goals and proposals in the app's folder: the demo reads them itself (the goal loop is the demo's; devices
	 * before 0.8 still read them for it). */
	async loadLoop() {
		const chat = this.chat;
		const ctx = context(chat);
		if (!ctx) return;
		const { conn, loop } = ctx;
		const run = ++loop.run;
		const current = () => run === loop.run && ctx.current();
		if (conn !== loop.connection) {
			loop.cache.clear();
			loop.connection = conn;
		} else if (loop.loading) {
			// Drain outstanding reads on this socket. Of several queued
			// refreshes only the latest needs to run.
			await loop.loading;
			if (!current()) return;
		}
		loop.loading = this.#refresh(loop, current);
		await loop.loading;
		if (loop.run === run) loop.loading = undefined;
	}

	async #refresh(loop: Loop, current: () => boolean) {
		const chat = this.chat;
		const today = new Date().toLocaleDateString('sv'); // YYYY-MM-DD, local
		try {
			if (!atLeast(chat.info?.version, '0.8.0')) {
				const [goals, proposals] = await Promise.all([
					chat.conn!.request<{ goals: Goal[] }>('_webacp/goals', { today }),
					chat.conn!.request<{ proposals: Proposal[] }>('_webacp/proposals')
				]);
				if (!current()) return;
				chat.goals = goals.goals;
				chat.proposals = proposals.proposals;
				return;
			}
			const next = new Map<string, Cached>();
			const [goals, proposals] = await Promise.all([
				this.#readFolder('goals', ['README.MD', 'PROBLEMS.MD'], current, loop.cache, next),
				this.#readFolder('proposals', ['README.MD'], current, loop.cache, next)
			]);
			if (!current()) return;
			loop.cache = next;
			const truncated = !!(goals.truncated || proposals.truncated);
			if (truncated && !loop.truncated) chat.notice('This computer returned a partial folder listing. Some goals or proposals may be missing.', 'info');
			loop.truncated = truncated;
			chat.goals = goals.read.map((f) => goalOf(f.name, f.text, today));
			chat.proposals = sortProposals(proposals.read.map((f) => proposalOf(f.name, f.text)));
		} catch {
			// An older device: no goal loop.
		}
	}

	/** The person's answer on a proposal, written into its Status line; an agent applies an approved one in the
	 * next conversation. */
	async answerProposal(proposal: Proposal, answer: 'approved' | 'declined', note = '') {
		const chat = this.chat;
		const ctx = context(chat);
		if (!ctx) return chat.notice('Connect to the computer before answering a proposal.', 'error');
		const { conn, loop, current } = ctx;
		if (loop.answering.has(proposal.file)) return;
		// The button can belong to the previous sidebar while a device changes.
		if (!chat.proposals.some((p) => p.file === proposal.file && p.text === proposal.text)) {
			return chat.notice('Review the current proposal before answering.', 'error');
		}
		loop.answering.add(proposal.file);
		let path: string | undefined;
		try {
			if (!atLeast(chat.info?.version, '0.8.0')) {
				await conn.request('_webacp/proposals/answer', { file: proposal.file, answer, ...(note ? { note } : {}) });
			} else {
				const { entries } = await conn.request<{ entries: Entry[] }>('_webacp/workspace/files', { path: 'proposals' });
				if (!current()) return;
				const file = entries.find((f) => !f.folder && f.name === proposal.file);
				if (!file) throw new Error(`The proposal ${proposal.file} is no longer there`);
				path = file.path;
				const fresh = await conn.request<{ text: string }>('_webacp/file/read', { path });
				if (!current()) return;
				if (!isOpen(fresh.text)) throw new Error('This proposal has been answered already');
				if (fresh.text !== proposal.text) throw new Error('This proposal changed. Review it before answering.');
				const date = new Date().toLocaleDateString('sv');
				await conn.request('_webacp/workspace/write', { path: `proposals/${proposal.file}`, content: answered(fresh.text, answer, note, date) });
			}
			if (!current()) return;
			chat.toast(answer === 'approved' ? `Approved: the agent applies it in your next conversation here.` : 'Declined.');
		} catch (error) {
			if (!current()) return;
			chat.notice(message(error), 'error');
		} finally {
			loop.answering.delete(proposal.file);
			if (path) loop.cache.delete(path);
		}
		await this.loadLoop();
	}
}
