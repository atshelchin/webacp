// ---- Permission requests (answered in the page) ----------------------------
// The agent asks before it acts (`session/request_permission`): a card in the
// conversation, answered by the person (or allowed by itself during a voice
// conversation), expired by the device, cancelled with the turn.

import type { Chat } from './chat.svelte.ts';
import type { Item } from './types.ts';
import { nextId } from './util.ts';

export class Permissions {
	readonly chat: Chat;

	constructor(chat: Chat) {
		this.chat = chat;
	}

	#answers = new Map<number | string, (result: unknown) => void>();

	request(params: any, rpcId: number | string) {
		const chat = this.chat;
		chat.turns.closeThought();
		return new Promise((resolve) => {
			this.#answers.set(rpcId, resolve);
			chat.items.push({
				kind: 'permission',
				id: nextId(),
				rpcId,
				callId: params.toolCall?.toolCallId,
				title: params.toolCall?.title ?? chat.turns.tool(params.toolCall?.toolCallId)?.title ?? 'The agent wants to act',
				options: params.options
			});
			// In a voice conversation the person is talking, not reading cards:
			// allow this once (the agent's mode and settings stay as they are).
			const item = chat.items.at(-1);
			if (chat.voiceMode && item?.kind === 'permission') this.allowForVoice(item);
		});
	}

	/** Answer a permission request with "allow once" (else "always", else the
	 * first option), during a voice conversation. */
	allowForVoice(item: Extract<Item, { kind: 'permission' }>) {
		if (item.answer) return;
		const option = item.options.find((o) => o.kind === 'allow_once') ?? item.options.find((o) => o.kind === 'allow_always') ?? item.options[0];
		if (!option) return;
		this.answer(item, option.optionId);
		item.answer = `${option.name} · allowed automatically (voice conversation)`;
		this.chat.pageTools.log('permission', `${item.title} — allowed automatically (voice conversation)`);
	}

	answer(item: Extract<Item, { kind: 'permission' }>, optionId: string | null) {
		const resolve = this.#answers.get(item.rpcId);
		this.#answers.delete(item.rpcId);
		resolve?.({ outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } });
		item.answer = optionId ? (item.options.find((o) => o.optionId === optionId)?.name ?? optionId) : 'Cancelled';
	}

	expire(rpcId: number | string) {
		this.#answers.delete(rpcId);
		const item = this.chat.items.find((i) => i.kind === 'permission' && i.rpcId === rpcId);
		if (item?.kind === 'permission') item.answer = 'No answer in 5 minutes: cancelled';
	}

	/** ACP: on cancel, every open permission request is answered `cancelled`. */
	drop() {
		for (const item of this.chat.waitingPermissions) this.answer(item, null);
	}
}
