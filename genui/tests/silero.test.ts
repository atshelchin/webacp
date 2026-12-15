// The hand-written Silero VAD (src/chat/vad/silero.ts) against the ONNX model's own output
// (tests/fixtures/silero-ref.json, made by tools/silero/export.py: 3 s of Chinese speech,
// key clicks and room hiss), and its cost: it runs every 32 ms while a voice conversation is on.
import { describe, expect, test } from 'bun:test';
import { SILERO_CHUNK, SILERO_VALUES, Silero, decodeSileroWeights } from '../src/chat/vad/silero.ts';

const weights = decodeSileroWeights(await Bun.file(new URL('../src/chat/vad/silero-16k.bin', import.meta.url)).arrayBuffer());
const ref: { audio: string; probs: number[] } = await Bun.file(new URL('./fixtures/silero-ref.json', import.meta.url)).json();
const bytes = Buffer.from(ref.audio, 'base64');
const audio = Float32Array.from(new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2), (v) => v / 32768);
const run = (s: Silero) => ref.probs.map((_, k) => s.process(audio.subarray(k * SILERO_CHUNK, (k + 1) * SILERO_CHUNK)));

describe('Silero VAD, by hand', () => {
	test('the weights file: header, count, float16', () => {
		expect(weights.length).toBe(SILERO_VALUES);
		expect(weights.every(Number.isFinite)).toBe(true);
		expect(() => decodeSileroWeights(new ArrayBuffer(4))).toThrow('not a Silero VAD weights file');
		const cut = new Uint8Array(16);
		cut.set([0x53, 0x56, 0x41, 0x44, 0xff, 0, 0, 0]);
		expect(() => decodeSileroWeights(cut.buffer)).toThrow('cut short');
	});

	test('every chunk as the ONNX model has it (float16 weights): same decisions, within 0.005', () => {
		const got = run(new Silero(weights));
		let worst = 0;
		for (let k = 0; k < got.length; k++) worst = Math.max(worst, Math.abs(got[k]! - ref.probs[k]!));
		expect(worst).toBeLessThan(0.005);
		expect(got.map((p) => p > 0.5)).toEqual(ref.probs.map((p) => p > 0.5));
		// The fixture has both: speech and not.
		expect(ref.probs.filter((p) => p > 0.5).length).toBeGreaterThan(20);
		expect(ref.probs.filter((p) => p < 0.2).length).toBeGreaterThan(20);
	});

	test('reset: a new stream gives the same answers again', () => {
		const s = new Silero(weights);
		const first = run(s);
		s.reset();
		expect(run(s)).toEqual(first);
	});

	test('cheap enough to run on every 32 ms of audio: well under 2 ms a chunk', () => {
		const s = new Silero(weights);
		run(s);
		const start = performance.now();
		const rounds = 5;
		for (let r = 0; r < rounds; r++) run(s);
		const ms = (performance.now() - start) / (rounds * ref.probs.length);
		console.log(`silero: ${ms.toFixed(3)} ms per 32 ms chunk`);
		expect(ms).toBeLessThan(2);
	});
});

describe('the VAD worklet (src/chat/vad/worklet.ts)', () => {
	test('src/chat/vad/worklet.gen.js is up to date (run `bun src/chat/vad/build-worklet.ts`)', async () => {
		const { WORKLET_OUTPUT, bundleWorklet } = await import('../src/chat/vad/build-worklet.ts');
		expect(await Bun.file(WORKLET_OUTPUT).text()).toBe(await bundleWorklet());
	});

	test('a 48 kHz microphone, brought to 16 kHz: the same decisions as the 16 kHz audio itself', async () => {
		(globalThis as any).AudioWorkletProcessor ??= class {
			port = { postMessage() {} };
		};
		const { Downsampler } = await import('../src/chat/vad/worklet.ts');
		// The fixture at 48 kHz (band-limited: each 16 kHz sample held, then smoothed by the low-pass anyway).
		const high = new Float32Array(audio.length * 3);
		for (let i = 0; i < audio.length; i++) {
			const next = audio[i + 1] ?? audio[i]!;
			for (let k = 0; k < 3; k++) high[i * 3 + k] = audio[i]! + ((next - audio[i]!) * k) / 3;
		}
		const s = new Silero(weights);
		const got: number[] = [];
		const down = new Downsampler(48_000, (chunk) => void got.push(s.process(chunk)));
		// In render quanta of 128, as the audio thread gives them.
		for (let at = 0; at < high.length; at += 128) down.push(high.subarray(at, at + 128));
		expect(got.length).toBeGreaterThanOrEqual(ref.probs.length - 1);
		let same = 0;
		for (let k = 0; k < Math.min(got.length, ref.probs.length); k++) if (got[k]! > 0.5 === ref.probs[k]! > 0.5) same++;
		expect(same / ref.probs.length).toBeGreaterThan(0.9);
		// 44.1 kHz too (not a whole ratio): as many chunks as the audio's length gives.
		const odd: number[] = [];
		const down44 = new Downsampler(44_100, () => void odd.push(0));
		down44.push(new Float32Array(44_100 * 2));
		expect(odd.length).toBe(Math.floor((2 * 16_000) / 512));
	});
});
