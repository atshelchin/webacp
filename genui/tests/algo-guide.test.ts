// The sandbox library registry, the `libs` guide and the vendor bundles stay in step:
// every library has an entry and a one-line summary, the guide documents exactly the
// keys of each API object, and each bundle is one network-free classic script.
import { describe, expect, test } from 'bun:test';
import { bundleVendor, vendorNames } from '../scripts/build.ts';
import { LIB_API, apiName } from '../src/algo/guide.ts';
import { getGuide } from '../src/core/guides.ts';
import { describeComponents, getComponent } from '../src/core/registry.ts';
import { VENDOR_LIBS } from '../src/vendor/index.ts';
import { crypto } from '../src/algo/crypto.ts';
import { eth } from '../src/algo/eth.ts';
import { identicon } from '../src/algo/identicon.ts';
import { pq } from '../src/algo/pq.ts';
import { webauthn } from '../src/algo/webauthn.ts';
import { zip } from '../src/algo/zip.ts';

const APIS: Record<string, object> = { eth, crypto, pq, webauthn, zip, identicon };

describe('libs guide', () => {
	for (const [name, api] of Object.entries(APIS)) {
		test(`${name}: documented names = API keys; registered with a one-line summary`, () => {
			const documented = LIB_API[name].flatMap(([, lines]) => lines.map(apiName));
			expect(new Set(documented).size).toBe(documented.length);
			expect([...documented].sort()).toEqual(Object.keys(api).sort());
			expect(VENDOR_LIBS[name]?.summary).toBeString();
			expect(VENDOR_LIBS[name].summary).not.toContain('\n');
			expect(vendorNames()).toContain(name);
		});
	}
	test('the guide topic is registered and states the caveats', async () => {
		const text = (await getGuide('libs'))!;
		expect(text).toContain("await genui.lib('<name>')");
		for (const must of ['No network', 'NOT been independently audited', 'Falcon is experimental', 'seed phrases', 'gone when it closes']) expect(text).toContain(must);
		for (const name of Object.keys(APIS)) expect(text).toContain(`${name} — `);
	});
	test('identicon component is registered and described', () => {
		expect(getComponent('identicon')).toBeDefined();
		expect(describeComponents()).toContain('identicon — Nimiq identicon');
	});
});

describe('vendor bundles', () => {
	for (const name of Object.keys(APIS)) {
		test(`${name}: one classic script, assigns GenUILib.${name}, no network code`, async () => {
			const js = await bundleVendor(name);
			expect(js.startsWith('(()=>{') || js.startsWith('(() => {')).toBe(true);
			expect(js).toContain('GenUILib');
			for (const bad of ['WebSocket', 'XMLHttpRequest', 'EventSource', 'sendBeacon', 'import(', 'importScripts', 'require(']) expect(js, bad).not.toContain(bad);
			// identicon: upstream keeps one fetch() for its external-sprite build; it is unreachable
			// with the inlined sprite (the browser test asserts no request is made).
			expect(js.split('fetch(').length - 1, 'fetch').toBe(name === 'identicon' ? 1 : 0);
			// Evaluate it as a classic script would run.
			const g: any = { crypto: globalThis.crypto };
			new Function('globalThis', 'self', 'window', js)(g, g, g);
			expect(Object.keys(g.GenUILib[name]).sort()).toEqual(Object.keys(APIS[name]).sort());
		}, 30_000);
	}
});
