// tests/vad-run.ts's page: the browser microphone (src/chat/voice.ts) with Silero VAD on the
// audio thread; it logs every answer the VAD gives, with the time it came.
import { openBrowserMic } from '../src/chat/voice.ts';
import type { MicLike } from '../src/chat/types.ts';
import { SILERO_CHUNK, Silero, decodeSileroWeights } from '../src/chat/vad/silero.ts';
import weightsUrl from '../src/chat/vad/silero-16k.bin' with { type: 'file' };

const log: [number, number, number][] = [];
let mic: MicLike | null = null;
let t0 = 0;
(window as any).V = {
	async start() {
		mic = await openBrowserMic();
		t0 = performance.now();
		mic.tick!(() => void log.push([performance.now() - t0, mic!.speech!(), mic!.level()]));
		return 1;
	},
	log: () => log,
	stop: () => mic?.close(),
	/** Records `ms`, then the recording from 0 to 3.5 s without 0.5–1.5 s: its length and that it is a WAV. */
	async record(ms: number) {
		const r = mic!.record();
		await new Promise((done) => setTimeout(done, ms));
		const rec = await r.finish(0, 3.5, [[0.5, 1.5]]);
		return { seconds: rec.seconds, mime: rec.mime, riff: atob(rec.data.slice(0, 8)).slice(0, 4) };
	},
	/** The system's default input changes: a mic with `lost` is closed and says so, once; a change of something else is not one. */
	async defaultChanges() {
		const media = navigator.mediaDevices;
		const real = media.enumerateDevices.bind(media);
		let group = '';
		media.enumerateDevices = async () => (await real()).map((d) => (d.kind === 'audioinput' && d.deviceId === 'default' && group ? ({ ...d.toJSON(), groupId: group } as MediaDeviceInfo) : d));
		let lost = 0;
		const call = await openBrowserMic({ lost: () => void lost++ });
		const settled = () => new Promise((done) => setTimeout(done, 300));
		await settled();
		media.dispatchEvent(new Event('devicechange'));
		await settled();
		const sameDefault = lost;
		group = 'headphones';
		media.dispatchEvent(new Event('devicechange'));
		media.dispatchEvent(new Event('devicechange'));
		await settled();
		const after = lost;
		call.close();
		media.enumerateDevices = real;
		return { sameDefault, after };
	},
	/** ms per 32 ms chunk in this browser (the same code the worklet runs), on noise. */
	async bench() {
		const s = new Silero(decodeSileroWeights(await (await fetch(weightsUrl)).arrayBuffer()));
		const chunk = Float32Array.from({ length: SILERO_CHUNK }, () => Math.random() * 0.2 - 0.1);
		for (let i = 0; i < 200; i++) s.process(chunk);
		const start = performance.now();
		for (let i = 0; i < 2000; i++) s.process(chunk);
		return (performance.now() - start) / 2000;
	},
};
