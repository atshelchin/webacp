// The invitation of `webacp link` as an app reads it (PROTOCOL.md §2.2.1).
import { describe, expect, test } from 'bun:test';
import { parseHash, parseInvitation, validRelay } from './invitation.ts';

const id = 'abcDEF_-0123456789';

describe('invitations', () => {
	test('a scanned code: webacp:join, or a link with #join= or ?join=', () => {
		expect(parseInvitation(`webacp:join?invite=${id}&relay=${encodeURIComponent('wss://r.example.com')}`)).toEqual({ invite: id, relay: 'wss://r.example.com' });
		expect(parseInvitation(`  webacp:join?invite=${id}\n`)).toEqual({ invite: id, relay: undefined });
		expect(parseInvitation(`https://app.example.com/app/#join=${id}`)).toEqual({ invite: id, relay: undefined });
		expect(parseInvitation(`https://app.example.com/?join=${id}`)).toEqual({ invite: id, relay: undefined });
		expect(parseInvitation(`https://app.example.com/#join=${id}&relay=ws%3A%2F%2Flocalhost%3A8787%2F`)).toEqual({ invite: id, relay: 'ws://localhost:8787' });
	});

	test('anything else is not an invitation; a relay that is not a bare ws(s) origin is dropped', () => {
		expect(parseInvitation('webacp:join?invite=short')).toBeNull();
		expect(parseInvitation(`webacp:join?invite=${id}x${'y'.repeat(60)}`)).toBeNull();
		expect(parseInvitation(`webacp:join?invite=${id}%20`)).toBeNull();
		expect(parseInvitation('hello')).toBeNull();
		for (const relay of ['https://evil', 'wss://r.example.com/path', 'wss://r.example.com?x=1', 'wss://a b', 'javascript:alert(1)'])
			expect(parseInvitation(`webacp:join?invite=${id}&relay=${encodeURIComponent(relay)}`)).toEqual({ invite: id, relay: undefined });
	});

	test("an app's address: the invitation, its relay and the conversation it opens", () => {
		expect(parseHash(`#join=${id}&relay=wss%3A%2F%2Fr.example.com%2F&c=s1`)).toEqual({ invite: id, relay: 'wss://r.example.com', open: 's1' });
		expect(parseHash('#join=short&relay=https%3A%2F%2Fevil&c=')).toEqual({});
		expect(parseHash(`c=${'x'.repeat(201)}`)).toEqual({});
	});

	test('relays the person may choose: wss://, ws:// only on this machine', () => {
		expect(validRelay('wss://relay.example.com/')).toBe('wss://relay.example.com');
		expect(validRelay(' wss://relay.example.com:8443 ')).toBe('wss://relay.example.com:8443');
		expect(validRelay('ws://relay.example.com')).toBeNull();
		expect(validRelay('ws://localhost:8787')).toBe('ws://localhost:8787');
		expect(validRelay('ws://127.0.0.1')).toBe('ws://127.0.0.1');
		expect(validRelay('ws://[::1]:8787')).toBe('ws://[::1]:8787');
		expect(validRelay('https://relay.example.com')).toBeNull();
	});
});
