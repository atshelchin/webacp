// Real-browser checks of the algorithm libraries: the six vendor bundles (/vendor/<name>.js,
// built by browser-run) run as classic scripts, both in this page and in a sandboxed frame
// under the widget CSP (connect-src 'none'); each library gives its known answers; no
// library makes a network request; the identicon output under Chrome's DOMParser equals the
// upstream reference; the `identicon` component renders without layout shift.
import { widgetPolicy } from '../src/widget/policy.ts';
import { IDENTICON_VECTORS, ML_DSA_44_ZERO_SEED_PK_SHA256, normaliseIdenticon } from './algo-vectors.ts';
import { assert, equal, mount, test, until } from './harness.ts';

const NAMES = ['eth', 'crypto', 'pq', 'webauthn', 'zip', 'identicon'];

/** Runs inside this page and, as source text, inside the sandboxed frame: self-contained. */
async function knownAnswers(L: any): Promise<Record<string, unknown>> {
	const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
	const enc = new TextEncoder();
	const mail = {
		domain: { name: 'Ether Mail', version: '1', chainId: 1, verifyingContract: '0xCcCCccccCCCCcCCCCCCcCcCccCcCCCcCcccccccC' },
		types: {
			Person: [{ name: 'name', type: 'string' }, { name: 'wallet', type: 'address' }],
			Mail: [{ name: 'from', type: 'Person' }, { name: 'to', type: 'Person' }, { name: 'contents', type: 'string' }],
		},
		primaryType: 'Mail',
		message: { from: { name: 'Cow', wallet: '0xCD2a3d9F938E13CD947Ec05AbC7FE734Df8DD826' }, to: { name: 'Bob', wallet: '0xbBbBBBBbbBBBbbbBbbBbbbbBBbBbbbbBbBbbBBbB' }, contents: 'Hello, Bob!' },
	};
	const k = L.pq.ml_dsa44.keygen(new Uint8Array(32));
	const msg = enc.encode('pq');
	const sig = L.pq.ml_dsa44.sign(msg, k.secretKey);
	const p256 = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
	const signed = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, p256.privateKey, msg));
	const pub = new Uint8Array(await crypto.subtle.exportKey('raw', p256.publicKey));
	const gz = await L.zip.gzip(enc.encode('hello zip'));
	return {
		keccak: L.eth.keccak256('0x'),
		selector: L.eth.toFunctionSelector('transfer(address,uint256)'),
		eip712: L.eth.hashTypedData(mail),
		checksum: L.eth.getAddress('0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed'),
		sha256: hex(L.crypto.sha256('abc')),
		p256: L.crypto.p256.verify(L.crypto.derToRaw(L.crypto.rawToDer(signed)), L.crypto.sha256(msg), pub),
		mlDsaPk: hex(L.crypto.sha256(k.publicKey)),
		mlDsa: L.pq.ml_dsa44.verify(sig, msg, k.publicKey) && !L.pq.ml_dsa44.verify(sig, enc.encode('pQ'), k.publicKey),
		cbor: JSON.stringify(L.webauthn.decodeCbor(new Uint8Array([0x83, 1, 2, 3]))),
		zip: `${new TextDecoder().decode(await L.zip.gunzip(gz))}:${L.zip.crc32(enc.encode('123456789'))}`,
		identicon: await L.identicon.svg('alice'),
	};
}

const sha256 = async (s: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))), (x) => x.toString(16).padStart(2, '0')).join('');
const resources = () => performance.getEntriesByType('resource').length;

async function expectKnown(r: Record<string, unknown>, where: string): Promise<void> {
	equal(r.keccak, '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470', `${where} keccak256`);
	equal(r.selector, '0xa9059cbb', `${where} selector`);
	equal(r.eip712, '0xbe609aee343fb3c4b28e1df9e632fca64fcfaede20f02e86244efddf30957bd2', `${where} EIP-712`);
	equal(r.checksum, '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', `${where} EIP-55`);
	equal(r.sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', `${where} sha256`);
	equal(r.p256, true, `${where} P-256 (WebCrypto → noble)`);
	equal(r.mlDsaPk, ML_DSA_44_ZERO_SEED_PK_SHA256, `${where} ML-DSA-44 keygen`);
	equal(r.mlDsa, true, `${where} ML-DSA-44 sign/verify`);
	equal(r.cbor, '[1,2,3]', `${where} CBOR`);
	equal(r.zip, 'hello zip:3421780262', `${where} gzip + crc32`);
	equal(await sha256(normaliseIdenticon(String(r.identicon))), IDENTICON_VECTORS.find(([i]) => i === 'alice')![1], `${where} identicon`);
}

const texts = new Map<string, string>();
let L: any;

test('the six bundles load and run as classic scripts; each exposes GenUILib.<name>', async () => {
	for (const name of NAMES) {
		const res = await fetch(`/vendor/${name}.js`);
		assert(res.ok, `/vendor/${name}.js: ${res.status}`);
		texts.set(name, await res.text());
	}
	const before = resources();
	for (const [name, text] of texts) {
		const s = document.createElement('script');
		s.textContent = text;
		document.head.append(s);
		assert((globalThis as any).GenUILib?.[name], `GenUILib.${name} missing`);
	}
	L = (globalThis as any).GenUILib;
	await expectKnown(await knownAnswers(L), 'page');
	equal(resources(), before, 'network requests made by the libraries');
});

test(`identicons under Chrome's DOMParser equal the upstream reference (${IDENTICON_VECTORS.length} inputs), no request`, async () => {
	const before = resources();
	for (const [input, hash] of IDENTICON_VECTORS) {
		const svg = normaliseIdenticon(await L.identicon.svg(input));
		if ((await sha256(svg)) !== hash) throw new Error(`${JSON.stringify(input)}: differs from upstream; drawn: ${svg.slice(700, 1300)}`);
	}
	equal(resources(), before, 'network requests');
});

test('zip: deflate-raw bomb stopped at the cap in Chrome', async () => {
	const bomb = await L.zip.deflateRaw(new Uint8Array(64 * 1024 * 1024));
	let err = '';
	await L.zip.inflateRaw(bomb, { maxSize: 1024 * 1024 }).catch((e: Error) => (err = e.message));
	assert(/exceeds/.test(err), `expected a cap error, got "${err}"`);
});

test('in a sandboxed frame under the widget CSP: known answers, no request, no CSP violation', async () => {
	const csp = widgetPolicy([]);
	assert(csp.includes("connect-src 'none'"), 'widget policy has connect-src none');
	const frameScript = `
		const violations = [];
		addEventListener('securitypolicyviolation', (e) => violations.push(e.violatedDirective + ' ' + e.blockedURI));
		addEventListener('message', async (ev) => {
			try {
				for (const [name, text] of ev.data.libs) { const s = document.createElement('script'); s.textContent = text; document.head.append(s); }
				const run = (0, eval)('(' + ev.data.check + ')');
				const r = await run(globalThis.GenUILib);
				const seen = violations.slice();
				const fetchBlocked = await fetch('data:,x').then(() => false, () => true);
				parent.postMessage({ r, names: Object.keys(globalThis.GenUILib), resources: performance.getEntriesByType('resource').length, violations: seen, fetchBlocked, origin: String(location.origin) }, '*');
			} catch (e) { parent.postMessage({ error: String(e && e.stack || e) }, '*'); }
		});
		parent.postMessage({ ready: true }, '*');`;
	const frame = document.createElement('iframe');
	frame.setAttribute('sandbox', 'allow-scripts');
	frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><script>${frameScript}</script>`;
	let reply: any = null;
	let ready = false;
	const onMessage = (e: MessageEvent) => {
		if (e.source !== frame.contentWindow) return;
		if (e.data?.ready) ready = true;
		else reply = e.data;
	};
	addEventListener('message', onMessage);
	document.body.append(frame);
	try {
		await until(() => ready, 'frame ready', 10_000);
		frame.contentWindow!.postMessage({ libs: [...texts], check: knownAnswers.toString() }, '*');
		await until(() => reply, 'frame result', 30_000);
		assert(!reply.error, reply.error);
		equal(reply.origin, 'null', 'opaque origin');
		equal([...reply.names].sort(), [...NAMES].sort(), 'GenUILib in the frame');
		await expectKnown(reply.r, 'frame');
		equal(reply.resources, 0, 'network requests in the frame');
		equal(reply.violations, [], 'CSP violations');
		equal(reply.fetchBlocked, true, 'fetch is blocked in the frame (connect-src none)');
	} finally {
		removeEventListener('message', onMessage);
		frame.remove();
	}
});

test('identicon component: lazy chunk, data: image, accessible name, fixed size before and after load, updates', async () => {
	const doc = (revision: number, value: string, extra: object = {}) => ({ version: 1, id: 'ic', revision, root: { id: 'root', type: 'column', children: [{ id: 'av', type: 'identicon', value, size: 'lg', ...extra }] } });
	const m = mount(doc(1, 'alice'));
	try {
		const el = m.$('av');
		const before = el.getBoundingClientRect();
		equal([before.width, before.height], [64, 64], 'size before load');
		equal(el.getAttribute('role'), 'img', 'role');
		equal(el.getAttribute('aria-label'), 'Identicon for alice', 'aria-label');
		const img = el.querySelector('img')!;
		await until(() => el.hasAttribute('data-loaded') && img.complete, 'identicon loaded', 10_000);
		equal(img.getAttribute('src'), await L.identicon.dataUrl('alice'), 'same image as the identicon library');
		equal(img.alt, '', 'img is decorative (the wrapper has the name)');
		const after = el.getBoundingClientRect();
		equal([after.width, after.height], [64, 64], 'size after load');
		assert(img.naturalWidth > 0, 'image decoded');

		const r = m.runtime.host.applyDocument(doc(2, 'bob', { shape: 'circle', label: 'Bob' }));
		assert(r.ok, 'revision 2 applies');
		const bob = await L.identicon.dataUrl('bob');
		await until(() => img.getAttribute('src') === bob && el.hasAttribute('data-loaded'), 'bob drawn', 10_000);
		equal(el.getAttribute('aria-label'), 'Bob', 'label prop');
		equal(el.dataset.shape, 'circle', 'shape token');
		equal(m.errors, [], 'runtime errors');
	} finally {
		m.done();
	}
});
