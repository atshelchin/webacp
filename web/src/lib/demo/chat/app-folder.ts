// This page's own folder on the computer, and the demo's goal loop in it
// (coach/): the goals and proposals the page reads there, and the person's
// answer on a proposal written back.

import { answered, goalOf, isOpen, proposalOf, sortProposals, type Goal, type Proposal } from '../coach/loop.ts';
import type { Chat } from './chat.svelte.ts';
import { atLeast, message } from './util.ts';

export class AppFolder {
	readonly chat: Chat;

	constructor(chat: Chat) {
		this.chat = chat;
	}

	/** This page's own folder on the computer: where agents keep the app's
	 * data (docs/PROTOCOL.md §3.11). Made on first use. */
	async useAppFolder() {
		const chat = this.chat;
		const made = await chat.conn!.request<{ path: string; created: boolean }>('_webacp/workspace');
		if (chat.info) chat.info.workspace = made.path;
		await chat.useFolder(made.path);
		chat.conversations.loadRecorded();
	}

	/** The Markdown files of one folder of the app's (`goals`, `proposals`), with their text. */
	async #readFolder(folder: string, skip: string[]): Promise<{ name: string; path: string; text: string }[]> {
		const listed = await this.chat.conn!.request<{ entries: { name: string; path: string; folder: boolean }[] }>('_webacp/workspace/files', { path: folder }).catch(() => ({ entries: [] }));
		const files = listed.entries.filter((e) => !e.folder && e.name.endsWith('.md') && !skip.includes(e.name.toUpperCase()));
		const read = await Promise.all(
			files.map((f) =>
				this.chat.conn!.request<{ text?: string }>('_webacp/file/read', { path: f.path })
					.then((r) => ({ name: f.name, path: f.path, text: r.text ?? '' }))
					.catch(() => null)
			)
		);
		return read.filter((f): f is { name: string; path: string; text: string } => !!f);
	}

	/** The goals and proposals in the app's folder: the demo reads them itself (the goal loop is the demo's; devices
	 * before 0.8 still read them for it). */
	async loadLoop() {
		const chat = this.chat;
		if (!chat.info?.workspace || chat.status !== 'online') return;
		const today = new Date().toLocaleDateString('sv'); // YYYY-MM-DD, local
		try {
			if (!atLeast(chat.info.version, '0.8.0')) {
				const [goals, proposals] = await Promise.all([
					chat.conn!.request<{ goals: Goal[] }>('_webacp/goals', { today }),
					chat.conn!.request<{ proposals: Proposal[] }>('_webacp/proposals')
				]);
				chat.goals = goals.goals;
				chat.proposals = proposals.proposals;
				return;
			}
			const [goals, proposals] = await Promise.all([this.#readFolder('goals', ['README.MD', 'PROBLEMS.MD']), this.#readFolder('proposals', ['README.MD'])]);
			chat.goals = goals.sort((a, b) => a.name.localeCompare(b.name)).map((f) => goalOf(f.name, f.text, today));
			chat.proposals = sortProposals(proposals.map((f) => proposalOf(f.name, f.text)));
		} catch {
			// An older device: no goal loop.
		}
	}

	/** The person's answer on a proposal, written into its Status line; an agent applies an approved one in the
	 * next conversation. */
	async answerProposal(proposal: Proposal, answer: 'approved' | 'declined', note = '') {
		const chat = this.chat;
		try {
			if (!atLeast(chat.info?.version, '0.8.0')) {
				await chat.conn!.request('_webacp/proposals/answer', { file: proposal.file, answer, ...(note ? { note } : {}) });
			} else {
				const fresh = (await this.#readFolder('proposals', ['README.MD'])).find((f) => f.name === proposal.file);
				if (!fresh) throw new Error(`The proposal ${proposal.file} is no longer there`);
				if (!isOpen(fresh.text)) throw new Error('This proposal has been answered already');
				const date = new Date().toLocaleDateString('sv');
				await chat.conn!.request('_webacp/workspace/write', { path: `proposals/${proposal.file}`, content: answered(fresh.text, answer, note, date) });
			}
			chat.toast(answer === 'approved' ? `Approved: the agent applies it in your next conversation here.` : 'Declined.');
		} catch (error) {
			chat.notice(message(error), 'error');
		}
		await this.loadLoop();
	}
}
