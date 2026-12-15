// The agent's permission requests stay on screen for the person to
// answer, including during voice conversations (PROTOCOL §3.5).

import { NO_REPLY, type RpcId } from '../../../../../clients/ts/rpc.ts';
import type { Chat } from './chat.svelte.ts';
import type { Item } from './types.ts';
import { nextId } from './util.ts';

export class Permissions {
	readonly chat: Chat;

	constructor(chat: Chat) {
		this.chat = chat;
	}

	#answers = new Map<RpcId, { itemId: number; resolve: (result: unknown) => void }>();

	request(params: any, rpcId: RpcId) {
		const chat = this.chat;
		chat.turns.closeThought();
		this.expire(rpcId, 'Replaced by a newer request');
		return new Promise((resolve) => {
			const id = nextId();
			this.#answers.set(rpcId, { itemId: id, resolve });
			chat.items.push({
				kind: 'permission',
				id,
				rpcId,
				callId: params.toolCall?.toolCallId,
				title: params.toolCall?.title ?? chat.turns.tool(params.toolCall?.toolCallId)?.title ?? 'The agent wants to act',
				options: params.options
			});
		});
	}

	answer(item: Extract<Item, { kind: 'permission' }>, optionId: string | null) {
		const pending = this.#answers.get(item.rpcId);
		// An agent can reuse an RPC id. A late click must belong to this card.
		if (!pending || pending.itemId !== item.id) return;
		const option = optionId === null ? undefined : item.options.find((o) => o.optionId === optionId);
		if (optionId !== null && !option) return;
		this.#answers.delete(item.rpcId);
		pending.resolve({ outcome: option ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } });
		item.answer = option ? option.name : 'Cancelled';
	}

	/** The device has already closed this request. Settle the handler without a second reply. */
	expire(rpcId: RpcId, reason = 'No answer in 5 minutes: cancelled') {
		const pending = this.#answers.get(rpcId);
		if (!pending) return;
		this.#answers.delete(rpcId);
		pending.resolve(NO_REPLY);
		const item = this.chat.items.find((i) => i.id === pending.itemId);
		if (item?.kind === 'permission') item.answer = reason;
	}

	/** ACP: on cancel, every open permission request is answered `cancelled`. */
	drop() {
		for (const item of this.chat.waitingPermissions) this.answer(item, null);
	}
}
