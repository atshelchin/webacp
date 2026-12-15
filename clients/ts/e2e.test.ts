// End-to-end encryption (docs/PROTOCOL.md §2.5) against a device written from
// the protocol text (./fake-device.ts): the handshake, frames both ways, and
// the order every frame must keep.
import { describe, expect, test } from 'bun:test';
import { b64url, unb64url } from './base64url.ts';
import { finishOffer, makeOffer, type E2eSession } from './e2e.ts';
import { FakeDevice } from './fake-device.ts';
import { newPageKey } from './keys.ts';

/** A page and a device that agreed on keys. */
async function agreed(): Promise<{ device: FakeDevice; session: E2eSession }> {
	const page = await newPageKey();
	const device = await FakeDevice.make();
	const offer = await makeOffer(page.keys.privateKey, device.id);
	const accept = await device.accept(offer.params, page.key);
	return { device, session: await finishOffer(offer, accept, device.id, device.pub) };
}

describe('the handshake', () => {
	test('the offer is signed by the page key; only the owner fields it was given travel', async () => {
		const page = await newPageKey();
		const device = await FakeDevice.make();
		const offer = await makeOffer(page.keys.privateKey, device.id);
		expect(Object.keys(offer.params)).toEqual(['pub', 'sig']);
		expect(unb64url(offer.params.pub).length).toBe(32);
		const owner = await makeOffer(page.keys.privateKey, device.id, { grant: { message: 'm', signature: 's', extra: 1 } as any, label: 'L'.repeat(100) });
		expect(owner.params).toEqual({ pub: owner.pub, sig: owner.params.sig, grant: { message: 'm', signature: 's' }, label: 'L'.repeat(80) });
		await device.accept(owner.params, page.key); // throws if the signature does not verify
	});

	test('an accept not signed by the device is refused', async () => {
		const page = await newPageKey();
		const device = await FakeDevice.make();
		const impostor = await newPageKey();
		const offer = await makeOffer(page.keys.privateKey, device.id);
		const accept = await device.accept(offer.params, page.key, impostor.keys.privateKey);
		await expect(finishOffer(offer, accept, device.id, device.pub)).rejects.toThrow('not signed by the device');
	});

	test('a device key that is not the device id is refused', async () => {
		const page = await newPageKey();
		const device = await FakeDevice.make();
		const other = await FakeDevice.make();
		const offer = await makeOffer(page.keys.privateKey, device.id);
		const accept = await device.accept(offer.params, page.key);
		await expect(finishOffer(offer, accept, device.id, other.pub)).rejects.toThrow('does not match the device id');
		await expect(finishOffer(offer, { pub: 1 }, device.id, device.pub)).rejects.toThrow('malformed answer');
	});
});

describe('frames', () => {
	test('seal and open round trip, both ways', async () => {
		const { device, session } = await agreed();
		const text = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/prompt', params: { text: 'héllo ✓' } });
		const frame = JSON.parse(await session.seal(text));
		expect(frame.method).toBe('_webacp/e2e');
		expect(frame.params.n).toBe(0);
		expect(await device.open(frame.params)).toBe(text);
		const back = JSON.parse(await device.seal('{"jsonrpc":"2.0","id":1,"result":{}}'));
		expect(await session.open(back.params)).toBe('{"jsonrpc":"2.0","id":1,"result":{}}');
	});

	test('frames are numbered in the order of the calls, from 0, with the nonce the protocol gives', async () => {
		const { device, session } = await agreed();
		const sealed = await Promise.all(['a', 'b', 'c', 'd'].map((m) => session.seal(m)));
		const frames = sealed.map((s) => JSON.parse(s).params);
		expect(frames.map((f) => f.n)).toEqual([0, 1, 2, 3]);
		// The device opens them with nonce = 4 zero bytes ‖ n (8 bytes, big-endian): in order only.
		await expect(device.open(frames[1])).rejects.toThrow('out of order');
		for (const [i, f] of frames.entries()) expect(await device.open(f)).toBe('abcd'[i]!);
	});

	test('a frame out of order, replayed or tampered with is refused', async () => {
		const { device, session } = await agreed();
		const skipped = JSON.parse(await device.seal('x', 1)).params;
		await expect(session.open(skipped)).rejects.toThrow('frame 1 out of order (expected 0)');
		const first = JSON.parse(await device.seal('y', 0)).params;
		expect(await session.open(first)).toBe('y');
		await expect(session.open(first)).rejects.toThrow('out of order'); // replayed
		const next = JSON.parse(await device.seal('z', 1)).params;
		const bytes = unb64url(next.c);
		bytes[0]! ^= 1;
		await expect(session.open({ n: 1, c: b64url(bytes) })).rejects.toThrow();
		expect(await session.open(next)).toBe('z'); // the tampered one did not count
	});

	test('opened in the order of the calls, even when a later one is asked first', async () => {
		const { device, session } = await agreed();
		const f0 = JSON.parse(await device.seal('0')).params;
		const f1 = JSON.parse(await device.seal('1')).params;
		expect(await Promise.all([session.open(f0), session.open(f1)])).toEqual(['0', '1']);
	});
});
