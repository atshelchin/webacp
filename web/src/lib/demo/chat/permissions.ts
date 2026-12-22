// The agent's permission requests stay on screen for the person to
// answer, including during voice conversations (PROTOCOL §3.5).

import { NO_REPLY, type RpcId } from '../../../../../clients/ts/rpc.ts';
import { playEarcon } from '../voice/voice.ts';
import type { Item, PermissionOption } from './types.ts';
import { ChatPart, nextId } from './util.ts';

/** The order the person sees and numbers (keys 1–9) a request's options in, whatever the agent's: allow,
 * then reject, a lasting "always allow" last (Claude Code lists it first: key 1 would grant it for good). */
export function orderedOptions<T extends { kind?: string }>(options: T[] = []): T[] {
	const rank = (o: T) => (o.kind === 'allow_always' ? 2 : (o.kind ?? '').startsWith('reject') ? 1 : 0);
	return options.map((o, i) => [o, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(([o]) => o);
}

/** Pick the safest non-destructive allow option for Turbo mode (`allow_once` first). */
export function pickAllowOption(options: PermissionOption[] = []): PermissionOption | undefined {
	return (
		options.find((o) => o.kind === 'allow_once') ??
		options.find((o) => o.optionId === 'allow_once' || o.optionId === 'allow') ??
		options.find((o) => !(o.kind ?? '').startsWith('reject') && o.kind !== 'allow_always') ??
		options.find((o) => o.kind === 'allow_always')
	);
}

type Card = Extract<Item, { kind: 'permission' }>;

/** The answer kept for a request that ended without one. */
export const CLOSED = 'webacp:closed';

export class Permissions extends ChatPart {
	#answers = new Map<RpcId, { itemId: number; resolve: (result: unknown) => void }>();

	isTurbo(): boolean {
		return this.chat.modes?.current === 'turbo' && !this.chat.agent?.deniedModes?.includes('turbo');
	}

	approveAllWaiting() {
		for (const item of [...this.chat.waitingPermissions]) {
			const allow = pickAllowOption(item.options);
			if (allow) this.answer(item, allow.optionId);
		}
	}

	request(params: any, rpcId: RpcId) {
		const chat = this.chat;
		chat.turns.closeThought();
		this.expire(rpcId, 'Replaced by a newer request');
		const options: PermissionOption[] = params.options ?? [];
		const inVoice = !!(chat.voiceMode || chat.callActive);
		const readOnlyVoice = inVoice && !chat.voiceMuted && params.toolCall?.kind === 'read';
		const readAllow = readOnlyVoice ? options.find((o) => o.kind === 'allow_once' || o.optionId === 'allow_once') : undefined;
		const allow = this.isTurbo() ? pickAllowOption(options) : readAllow;
		// Asked again after a dropped connection (§3.13): the card is here, and stayed.
		const here = chat.items.find((i): i is Card => i.kind === 'permission' && i.answer === undefined && i.rpcId === rpcId && i.callId === params.toolCall?.toolCallId);
		const card: Card = here ?? {
			kind: 'permission',
			id: nextId(),
			rpcId,
			callId: params.toolCall?.toolCallId,
			title: params.toolCall?.title ?? chat.turns.tool(params.toolCall?.toolCallId)?.title ?? 'The agent wants to act',
			options
		};
		if (allow) Object.assign(card, { answer: allow.name, auto: true });
		if (!here) chat.items.push(card);
		if (allow) return Promise.resolve({ outcome: { outcome: 'selected', optionId: allow.optionId } });
		if (inVoice && !chat.voiceMuted) playEarcon('attention');
		return new Promise((resolve) => void this.#answers.set(rpcId, { itemId: card.id, resolve }));
	}

	/** The connection went, not the question: the computer waits for the answer (5 minutes, §3.5). The cards stay,
	 * and can be answered once the agent is taken back. */
	suspend() {
		for (const { resolve } of this.#answers.values()) resolve(NO_REPLY);
		this.#answers.clear();
	}

	/** Back on the agent by `_webacp/resume` (§3.7), which does not ask again: what still waits is answered over `conn`. */
	takeUp(conn: { respond(id: RpcId, result: unknown): void }) {
		for (const { id, rpcId } of this.chat.waitingPermissions) {
			if (!this.#answers.has(rpcId)) this.#answers.set(rpcId, { itemId: id, resolve: (result) => result !== NO_REPLY && conn.respond(rpcId, result) });
		}
	}

	/** What nobody waits for any more (it was not asked again, the agent ended): said so, not as a choice anyone made. */
	close() {
		for (const item of this.chat.waitingPermissions) if (!this.#answers.has(item.rpcId)) item.answer = CLOSED;
	}

	answer(item: Card, optionId: string | null) {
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
