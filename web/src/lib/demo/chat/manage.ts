// Remote computer & agent management (`_webacp/manage*` and `_webacp/manage/terminal/*`).
// Runs over the active conversation's end-to-end encrypted WebAcp channel when
// the connected computer advertises `info.manage === true`.

import { unb64url } from '../../../../../clients/ts/base64url.ts';
import type { Checked, ManageJob, ManagedAgent, TerminalListener } from './types.ts';
import { ChatPart, message, sleep } from './util.ts';

export class Manage extends ChatPart {
	#terminals = new Map<string, TerminalListener>();
	#followGen = 0;

	get hasOpenTerminals(): boolean {
		return this.#terminals.size > 0;
	}

	resetTerminals() {
		this.#terminals.clear();
	}

	dispose() {
		this.#followGen++;
		this.#terminals.clear();
	}

	onTerminalOutput(term: string | undefined, data: string | undefined) {
		if (!term || !data) return;
		this.#terminals.get(term)?.output(unb64url(data));
	}

	onTerminalExit(term: string | undefined, code: number | null) {
		if (!term) return;
		const listener = this.#terminals.get(term);
		this.#terminals.delete(term);
		listener?.exit(code);
	}

	async #request<T = any>(method: string, params: unknown = {}): Promise<T> {
		const chat = this.chat;
		if (!chat.conn || chat.status !== 'online') throw new Error('The computer is not connected');
		return chat.conn.request<T>(method, params);
	}

	async loadManage() {
		const chat = this.chat;
		if (!chat.conn || chat.status !== 'online' || !chat.info?.manage) return;
		chat.s.manageLoading = true;
		chat.s.manageNote = '';
		try {
			const res = await this.#request<{ agents: ManagedAgent[]; jobs: ManageJob[]; os: string }>('_webacp/manage');
			if (chat.s.disposed || chat.status !== 'online') return;
			chat.s.managedAgents = res.agents;
			chat.s.manageOs = res.os;
			const nextJobs: Record<string, ManageJob> = { ...chat.s.manageJobs };
			for (const job of res.jobs) {
				nextJobs[job.agent] = job;
				if (job.state === 'running') void this.#follow(job.job);
			}
			chat.s.manageJobs = nextJobs;
		} catch (error) {
			if (!chat.s.disposed) chat.s.manageNote = message(error);
		} finally {
			chat.s.manageLoading = false;
		}
	}

	async #reloadAgents() {
		try {
			const res = await this.#request<{ agents: ManagedAgent[]; os: string }>('_webacp/manage');
			this.chat.s.managedAgents = res.agents;
			this.chat.s.manageOs = res.os;
		} catch {
			// keep existing list
		}
	}

	async #follow(jobId: string) {
		const gen = this.#followGen;
		const chat = this.chat;
		const deviceId = chat.device?.id;
		for (;;) {
			if (gen !== this.#followGen || chat.s.disposed || chat.device?.id !== deviceId) return;
			let snap: ManageJob;
			try {
				snap = await this.#request<ManageJob>('_webacp/manage/job', { job: jobId });
			} catch {
				return;
			}
			if (gen !== this.#followGen || chat.s.disposed || chat.device?.id !== deviceId) return;
			chat.s.manageJobs = { ...chat.s.manageJobs, [snap.agent]: snap };
			if (snap.state !== 'running') {
				await chat.refreshAgents();
				await this.#reloadAgents();
				if (snap.state === 'done' && snap.kind === 'install' && !chat.agentId) {
					const available = chat.info?.agents.find((a) => a.id === snap.agent && a.available);
					if (available) await chat.setAgent(available.id);
				}
				return;
			}
			await sleep(1000);
		}
	}

	async installAgent(id: string) {
		this.chat.s.manageNote = '';
		const { job } = await this.#request<{ job: string }>('_webacp/manage/install', { id });
		void this.#follow(job);
	}

	async loginAgent(id: string) {
		this.chat.s.manageNote = '';
		const { job } = await this.#request<{ job: string }>('_webacp/manage/login', { id });
		void this.#follow(job);
	}

	async answerManageJob(job: ManageJob, text: string) {
		const snap = await this.#request<ManageJob>('_webacp/manage/job/input', { job: job.job, text });
		this.chat.s.manageJobs = { ...this.chat.s.manageJobs, [snap.agent]: snap };
	}

	async cancelManageJob(job: ManageJob) {
		const snap = await this.#request<ManageJob>('_webacp/manage/job/cancel', { job: job.job });
		this.chat.s.manageJobs = { ...this.chat.s.manageJobs, [snap.agent]: snap };
	}

	dismissManageJob(agentId: string) {
		const { [agentId]: _, ...rest } = this.chat.s.manageJobs;
		this.chat.s.manageJobs = rest;
	}

	async setAgentKey(id: string, name: string, value: string | null) {
		const { keysSet } = await this.#request<{ keysSet: string[] }>('_webacp/manage/key', { id, name, value });
		this.chat.s.managedAgents = this.chat.s.managedAgents.map((a) => (a.id === id ? { ...a, keysSet } : a));
	}

	async checkAgent(id: string, trying: boolean) {
		const checked = await this.#request<Checked>(trying ? '_webacp/manage/try' : '_webacp/manage/check', { id });
		this.chat.s.managedAgents = this.chat.s.managedAgents.map((a) => (a.id === id ? { ...a, checked } : a));
	}

	async useAgentChoice(id: string, choice: string | null) {
		const { chosen } = await this.#request<{ chosen: string | null }>('_webacp/manage/use', { id, choice });
		this.chat.s.managedAgents = this.chat.s.managedAgents.map((a) => (a.id === id ? { ...a, chosen } : a));
	}

	async restartComputer() {
		await this.#request('_webacp/manage/restart');
		this.chat.s.manageNote = 'Restarting webacp on the computer…';
	}

	async openTerminal(cols: number, rows: number, listener: TerminalListener): Promise<string> {
		const { term } = await this.#request<{ term: string }>('_webacp/manage/terminal/open', { cols, rows });
		this.#terminals.set(term, listener);
		return term;
	}

	terminalInput(term: string, data: string) {
		this.chat.conn?.notify('_webacp/manage/terminal/input', { term, data });
	}

	terminalResize(term: string, cols: number, rows: number) {
		this.chat.conn?.notify('_webacp/manage/terminal/resize', { term, cols, rows });
	}

	closeTerminal(term: string) {
		this.#terminals.delete(term);
		this.chat.conn?.notify('_webacp/manage/terminal/close', { term });
	}
}
