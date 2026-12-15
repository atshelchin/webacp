// ---- Page tools ------------------------------------------------------------------
// The tools this page offers the agent (tools/tools.ts): registered with the
// device, run here when the agent calls one, and what they use from the
// conversation (`Host`): forms, figures, device actions, toasts.

import { RpcError } from '../../../../../clients/ts/rpc.ts';
import type { DeviceAction, FormSpec, PageTool, ToolResult } from '../tools/tools.ts';
import type { Chat } from './chat.svelte.ts';
import type { Item } from './types.ts';
import { message, nextId } from './util.ts';

export class PageTools {
	readonly chat: Chat;
	/** The request a page tool is running for (cards keep it, to be cancelled). */
	#call: number | string | undefined;

	constructor(chat: Chat) {
		this.chat = chat;
	}

	#tools: PageTool[] = [];

	/** The enabled page tools, as `_webacp/tools/register` takes them. */
	async registration() {
		const { TOOLS, INSTRUCTIONS } = await import('../tools/tools.ts');
		this.#tools = TOOLS;
		const tools = TOOLS.filter((t) => this.chat.enabled[t.name] !== false).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
		return { tools, instructions: INSTRUCTIONS };
	}

	/** Turn a page tool on or off (re-registered at once: agents see the
	 * change on their next turn or session). */
	async setEnabled(name: string, on: boolean) {
		const chat = this.chat;
		chat.enabled[name] = on;
		localStorage.setItem('webacp.tools', JSON.stringify($state.snapshot(chat.enabled)));
		if (chat.status === 'online' && chat.conn) await chat.conn.request('_webacp/tools/register', await this.registration()).catch(() => {});
	}

	log(name: string, detail: string) {
		this.chat.toolLog.unshift({ name, detail, at: new Date().toLocaleTimeString() });
	}

	async run(name: string, args: any, rpcId: number | string): Promise<ToolResult> {
		const tool = this.#tools.find((t) => t.name === name);
		if (!tool || this.chat.enabled[name] === false) throw new RpcError(-32601, `This page does not offer ${name}`);
		this.log(name, summarize(args));
		this.chat.turns.closeThought();
		this.#call = rpcId;
		try {
			return await tool.run(args ?? {}, this.chat);
		} catch (error) {
			return { content: [{ type: 'text', text: message(error) }], isError: true };
		}
	}

	// ---- Host: what the tools use ---------------------------------------------------
	#pending = new Map<number, (value: any) => void>();

	ask(spec: FormSpec): Promise<Record<string, unknown> | null> {
		const id = nextId();
		this.chat.items.push({ kind: 'form', id, rpcId: this.#call, spec });
		return new Promise((resolve) => this.#pending.set(id, resolve));
	}

	answerForm(item: Extract<Item, { kind: 'form' }>, values: Record<string, unknown> | null) {
		item.values = values;
		this.#pending.get(item.id)?.(values);
		this.#pending.delete(item.id);
	}

	widget(title: string, html: string) {
		const figure = `fig-${++this.chat.figures}`;
		this.chat.items.push({ kind: 'widget', id: nextId(), title, html, figure });
		return figure;
	}

	graph(spec: import('../render/GraphCard.svelte').GraphSpec) {
		const figure = `fig-${++this.chat.figures}`;
		this.chat.items.push({ kind: 'graph', id: nextId(), spec, figure });
		return figure;
	}

	chart(spec: import('../render/ChartCard.svelte').ChartSpec) {
		const figure = `fig-${++this.chat.figures}`;
		this.chat.items.push({ kind: 'chart', id: nextId(), spec, figure });
		return figure;
	}

	figure(id: string) {
		return this.chat.items.find((i): i is Extract<Item, { kind: 'widget' | 'graph' | 'chart' }> => (i.kind === 'widget' || i.kind === 'graph' || i.kind === 'chart') && i.figure === id);
	}

	deviceAction(request: DeviceAction): Promise<ToolResult> {
		const id = nextId();
		this.chat.items.push({ kind: 'device', id, rpcId: this.#call, request });
		return new Promise((resolve) => this.#pending.set(id, resolve));
	}

	finishDevice(item: Extract<Item, { kind: 'device' }>, outcome: string, result: ToolResult) {
		item.outcome = outcome;
		this.#pending.get(item.id)?.(result);
		this.#pending.delete(item.id);
	}

	toast(text: string) {
		const id = nextId();
		this.chat.toasts.push({ id, text });
		setTimeout(() => (this.chat.toasts = this.chat.toasts.filter((t) => t.id !== id)), 6000);
	}

	/** The agent cancelled a page tool call: close its card, if it has one. */
	cancelCall(rpcId: number | string) {
		this.log('cancelled by the agent', String(rpcId));
		for (const item of this.chat.items) {
			if (item.kind === 'form' && item.rpcId === rpcId && item.values === undefined) this.answerForm(item, null);
			if (item.kind === 'device' && item.rpcId === rpcId && !item.outcome)
				this.finishDevice(item, 'Cancelled by the agent', { content: [{ type: 'text', text: 'Cancelled.' }], isError: true });
		}
	}
}

function summarize(args: unknown) {
	const text = JSON.stringify(args ?? {});
	return text.length > 160 ? `${text.slice(0, 160)}…` : text;
}
