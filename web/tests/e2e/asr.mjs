// Speech recognition in the browser (src/lib/demo/listen.svelte.ts, static/asr/): the page as it is served, with no
// cross-origin isolation, loads the recognizer, downloads the model (240 MB, once: the browser profile is kept in
// the system's temporary folder between runs) and transcribes two clips, one Chinese and one English
// (fixtures/*.wav: 16 kHz mono, macOS `say`).
//
//   node tests/e2e/asr.mjs        (DEMO_URL as in demo.mjs)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const DEMO = process.env.DEMO_URL ?? 'http://localhost:5280/demo';
const here = path.dirname(fileURLToPath(import.meta.url));
let failures = 0;
const check = (ok, what, extra = '') => {
	console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${!ok && extra !== '' ? `  (${extra})` : ''}`);
	if (!ok) failures++;
};
const clips = Object.fromEntries(['zh', 'en'].map((c) => [c, fs.readFileSync(path.join(here, 'fixtures', `${c}.wav`)).toString('base64')]));

const profile = path.join(os.tmpdir(), 'webacp-demo-asr-profile');
const context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true });
try {
	const page = await context.newPage();
	await page.goto(DEMO);
	check((await page.evaluate(() => self.crossOriginIsolated)) === false, 'the page is not cross-origin isolated');
	const started = Date.now();
	const result = await page.evaluate(async (clips) => {
		// The page's own module is bundled; drive the worker the way listen.svelte.ts does.
		const worker = new Worker('/asr/recognizer.worker.js');
		const ask = (message, transfer = []) =>
			new Promise((resolve, reject) => {
				worker.onmessage = ({ data }) => {
					if (data.type === 'progress') return;
					if (data.type === 'error') reject(new Error(data.message));
					else resolve(data);
				};
				worker.onerror = (e) => reject(new Error(e.message));
				worker.postMessage(message, transfer);
			});
		const out = { threads: typeof SharedArrayBuffer !== 'undefined' && self.crossOriginIsolated };
		let t = performance.now();
		await ask({ type: 'load' });
		out.loadMs = Math.round(performance.now() - t);
		for (const [name, data] of Object.entries(clips)) {
			const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
			const pcm = new Int16Array(bytes.buffer, 44, (bytes.length - 44) >> 1);
			const samples = Float32Array.from(pcm, (v) => v / 32768);
			t = performance.now();
			const heard = await ask({ type: 'transcribe', id: 1, samples }, [samples.buffer]);
			out[name] = { text: heard.text, ms: Math.round(performance.now() - t), seconds: +(pcm.length / 16000).toFixed(1) };
		}
		worker.terminate();
		return out;
	}, clips);
	console.log(JSON.stringify(result));
	check(result.loadMs > 0, `the recognizer and its model load (${Math.round((Date.now() - started) / 1000)} s, first run downloads 240 MB)`);
	check(result.zh?.text === '今天下午3点，我要去医院看牙医，回来以后把读书清单整理一下，再给妈妈打个电话。', 'Chinese is heard word for word', result.zh?.text);
	check(/^Tomorrow morning, I need to finish the quarterly report, then call the bank about the mortgage,? and pick up groceries on the way home\.$/.test(result.en?.text ?? ''), 'English too', result.en?.text);
} catch (error) {
	check(false, 'the run went through', String(error).split('\n')[0]);
} finally {
	await context.close();
}
console.log(failures ? `${failures} FAILED` : 'all passed');
process.exit(failures ? 1 : 0);
