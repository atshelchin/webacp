// This page's own folder on the computer, and the demo's goal loop in it
// (coach/): the goals and proposals the page reads there, and the person's
// answer on a proposal written back.

import { answered, goalOf, isOpen, proposalOf, sortProposals, type Goal, type Proposal } from '../coach/loop.ts';
import type { Chat } from './chat.svelte.ts';
import { atLeast, message } from './util.ts';

type Entry = { name: string; path: string; folder: boolean; size?: number; modified?: number };
type Cached<T> = { path: string; size: number; modified: number; expires: number; units: number; item: T };
type Cache<T> = Map<string, Cached<T>>;
type Connection = NonNullable<Chat['conn']>;

async function sha256(text: string) {
	const bytes = new TextEncoder().encode(text);
	const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
	return Array.from(digest, (n) => n.toString(16).padStart(2, '0')).join('');
}

const CHANGED = 'This proposal changed. Review the latest version before answering.';

// Conversations have separate sockets but update the same sidebar. A slower
// refresh in a background conversation must not replace a newer result.
class Loop {
	device?: string;
	workspace = '';
	run = 0;
	connection: Chat['conn'] = null;
	loading = new WeakMap<Connection, Promise<void>>();
	goals: Cache<Goal> = new Map();
	proposals: Cache<Proposal> = new Map();
	answering = new Set<string>();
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
		chat.s.loopWarning = '';
	}
	const current = () => !chat.s.disposed && loops.get(chat.s) === loop && conn === chat.conn && device === chat.device?.id &&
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

	/** Parse each document as it arrives, with at most four readers per folder.
	 * Cache the parsed entries for up to a minute and one million text units. */
	async #readFolder<T extends Goal | Proposal>(
		folder: string, skip: string[], current: () => boolean, cache: Cache<T>, parse: (name: string, text: string) => T
	) {
		const conn = this.chat.conn!;
		const listed = await conn.request<{ entries: Entry[]; truncated?: boolean }>('_webacp/workspace/files', { path: folder }).catch(() => null);
		if (!listed) return null;
		const files = listed.entries.filter((e) => !e.folder && e.name.endsWith('.md') && !skip.includes(e.name.toUpperCase()));
		const items: T[] = [];
		const next: Cache<T> = new Map();
		let budget = 1_000_000;
		let partial = !!listed.truncated;
		const reader = async () => {
			while (current()) {
				const file = files.pop();
				if (!file) return;
				const { name, path, modified, size } = file;
				const cached = cache.get(name);
				if (cached && cached.path === path && cached.modified === modified && cached.size === size && cached.expires > Date.now()) {
					items.push(cached.item);
					if (cached.units <= budget) {
						next.set(name, cached);
						budget -= cached.units;
					}
					continue;
				}
				const body = await conn.request<{ text?: string; size?: number; modified?: number }>('_webacp/file/read', { path }).catch(() => null);
				if (!current()) return;
				if (typeof body?.text !== 'string') {
					partial = true;
					continue;
				}
				const item = parse(name, body.text);
				items.push(item);
				const units = 'text' in item ? item.text.length : body.text.length;
				if (typeof modified === 'number' && typeof size === 'number' && units <= budget &&
					(body.modified ?? modified) === modified && (body.size ?? size) === size) {
					next.set(name, { path, modified, size, item, units, expires: Date.now() + 60_000 });
					budget -= units;
				}
			}
		};
		await Promise.all(Array.from({ length: 4 }, reader));
		return { items: items.sort((a, b) => a.file.localeCompare(b.file)), next, partial };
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
			loop.goals.clear();
			loop.proposals.clear();
			loop.connection = conn;
		}
		// A → B → A may leave reads running on both sockets. Drain only
		// our own batch and coalesce queued refreshes into the latest one.
		const pending = loop.loading.get(conn);
		if (pending) {
			await pending;
			if (!current()) return;
		}
		const batch = this.#refresh(loop, current);
		loop.loading.set(conn, batch);
		try {
			await batch;
		} finally {
			if (loop.loading.get(conn) === batch) loop.loading.delete(conn);
		}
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
			const [goals, proposals] = await Promise.all([
				this.#readFolder('goals', ['README.MD', 'PROBLEMS.MD'], current, loop.goals, (file, text) => goalOf(file, text, today)),
				this.#readFolder('proposals', ['README.MD'], current, loop.proposals, (file, text) => {
					const proposal = proposalOf(file, text);
					// Only pending decisions use the full text. A large archive
					// of answered proposals should not evict all the open ones.
					if (proposal.status === 'open') return proposal;
					return { file, title: file, status: proposal.status, text: '' };
				})
			]);
			if (!current()) return;
			if (goals) loop.goals = goals.next;
			if (proposals) loop.proposals = proposals.next;
			const partial = !goals || !proposals || goals.partial || proposals.partial;
			// A sidebar refresh should never add messages to a conversation or
			// turn an empty chat into a saved one.
			const ambiguous = proposals?.items.find((p) => p.status === 'ambiguous');
			chat.s.loopWarning = partial ? 'Some goals or proposals may be missing or out of date.'
				: ambiguous ? 'Check the conflicting Status lines in ' + ambiguous.file + '.' : '';
			// A failed listing is not an empty directory. Preserve the last
			// known list and account for rechecks if the date changed overnight.
			if (goals) chat.goals = goals.items.map((goal) => {
				const check = goal.recheck;
				if (!check) return goal;
				const due = check.date.length === 10 && check.date <= today;
				return due === check.due ? goal : { ...goal, recheck: { ...check, due } };
			});
			if (proposals) chat.proposals = sortProposals(proposals.items);
		} catch {
			if (current() && atLeast(chat.info?.version, '0.8.0')) chat.s.loopWarning = 'Could not refresh goals and proposals.';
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
		if (!chat.proposals.includes(proposal) || proposal.status !== 'open') {
			return chat.notice('Review the current proposal before answering.', 'error');
		}
		loop.answering.add(proposal.file);
		try {
			if (!atLeast(chat.info?.version, '0.8.0')) {
				await conn.request('_webacp/proposals/answer', { file: proposal.file, answer, ...(note ? { note } : {}) });
			} else {
				const path = 'proposals/' + proposal.file;
				const date = new Date().toLocaleDateString('sv');
				const content = answered(proposal.text, answer, note, date);
				if (chat.info?.features?.includes('workspace-write-if-unchanged')) {
					// Bind the decision to precisely what was displayed. A conflict
					// never falls back to an unconditional write.
					const ifSha256 = await sha256(proposal.text);
					if (!current()) return;
					const result = await conn.request<{ written: boolean; reason?: string }>('_webacp/workspace/write', { path, content, ifSha256 });
					if (result?.written !== true) throw new Error(result?.reason === 'changed' ? CHANGED : 'The computer did not confirm this decision. Check the proposal before retrying.');
				} else {
					// Older devices ignore unknown parameters. Re-read as close as
					// possible to the write, as on the original 0.8 protocol.
					const { entries } = await conn.request<{ entries: Entry[] }>('_webacp/workspace/files', { path: 'proposals' });
					if (!current()) return;
					const file = entries.find((f) => !f.folder && f.name === proposal.file);
					if (!file) throw new Error('This proposal is no longer there.');
					const fresh = await conn.request<{ text: string }>('_webacp/file/read', { path: file.path });
					if (!current()) return;
					if (!isOpen(fresh.text)) throw new Error('This proposal has been answered already.');
					if (fresh.text !== proposal.text) throw new Error(CHANGED);
					await conn.request('_webacp/workspace/write', { path, content });
				}
			}
			if (current()) chat.toast(answer === 'approved' ? 'Approved. The agent applies it in your next conversation here.' : 'Declined.');
		} catch (error) {
			if (current()) chat.notice(message(error), 'error');
		} finally {
			loop.proposals.delete(proposal.file);
			try {
				if (current()) await this.loadLoop();
			} finally {
				loop.answering.delete(proposal.file);
			}
		}
	}
}
