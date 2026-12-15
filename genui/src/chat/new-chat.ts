// The built-in `chat.new` capability: a block's button starts the next conversation
// ("one lesson = one conversation"), optionally with its first message. Trusted page
// code like the account capabilities; the agent only names it in a `call` action, and
// it runs on the person's tap.
import type { Capability } from '../core/actions.ts';
import type { Hub } from './types.ts';

export const NEW_CHAT = 'chat.new';
const MAX_MESSAGE = 2000;

export function newChatCapability(hub: () => Hub | null): Capability {
	return {
		description: 'starts a new conversation with the same agent and folder (this one stays in the list); params {"message"?: its first message, ≤ 2000 characters}',
		async handler(params) {
			const h = hub();
			if (!h) return {};
			const message = typeof params.message === 'string' ? params.message.trim().slice(0, MAX_MESSAGE) : '';
			const current = h.current.peek();
			const next = await h.newConversation({ agentId: current.agentId.peek() || undefined, cwd: current.cwd.peek() || undefined });
			if (message) void next.send(message);
			return {};
		},
	};
}
