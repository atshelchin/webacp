import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { buildModel, FORMA_VERSION } from '../../src/lib/demo/render/forma.ts';

test('a failed Forma evaluation returns a report, skips export and frees the session', async (t) => {
	// Keep the real lazy loader. The offline edge module receives our engine
	// directly from the fetch stub instead of instantiating WASM.
	const base = `https://cdn.jsdelivr.net/npm/forma-3d@${FORMA_VERSION}`;
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			if (specifier !== `${base}/lib/edge.mjs`) return next(specifier, context);
			return { shortCircuit: true, url: 'data:text/javascript,export const loadForma = source => source' };
		}
	});
	t.after(() => hooks.deregister());
	const sessions = [];
	const glb = Uint8Array.of(1, 2, 3);
	const fetch = t.mock.method(globalThis, 'fetch', async (url) => {
		assert.equal(url, `${base}/wasm/forma.wasm`);
		return {
			createSession() {
				const session = {
					eval(code) {
						if (code === 'throws') throw new Error('invalid profile');
						if (code === 'string') throw 'missing part';
						if (code === 'reported') return { ok: false, text: 'invalid dimensions' };
						return { ok: true };
					},
					exportBytes: t.mock.fn(() => glb),
					free: t.mock.fn()
				};
				sessions.push(session);
				return session;
			}
		};
	});
	for (const [code, text] of [['throws', 'invalid profile'], ['string', 'missing part'], ['reported', 'invalid dimensions']]) {
		assert.deepEqual(await buildModel(code), { observation: { ok: false, text }, glb: null });
		assert.equal(sessions.at(-1).exportBytes.mock.callCount(), 0);
		assert.equal(sessions.at(-1).free.mock.callCount(), 1);
	}
	// A corrected model gets a fresh session on the same engine.
	assert.deepEqual(await buildModel('fixed'), { observation: { ok: true }, glb });
	assert.equal(sessions.length, 4);
	assert.equal(fetch.mock.callCount(), 1);
	assert.deepEqual(sessions.at(-1).exportBytes.mock.calls[0].arguments, ['glb']);
	assert.equal(sessions.at(-1).free.mock.callCount(), 1);
});
