// Generates the media fixtures for the browser tests and the gallery:
//   speech.wav  ~6 s mono 16-bit PCM, 8 kHz: speech-like bursts (syllables of a gliding
//               harmonic tone grouped into words), so real peaks have a recognisable shape.
//   clip.mp4 + poster.jpg  6 s 640×360 H.264/AAC with speech.wav as its audio (needs ffmpeg).
//   clip.vtt    WebVTT captions for the clip.
// Usage: bun tests/assets/make-assets.ts
const dir = import.meta.dir;
const RATE = 8000;
const SECONDS = 6;

const pcm = new Float32Array(RATE * SECONDS);
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
for (let t = 0.3; t < SECONDS - 0.6; t += 0.22 + rnd() * 0.3) {
	// one word: 2–5 syllables
	for (let s = 2 + Math.floor(rnd() * 4); s > 0 && t < SECONDS - 0.5; s--) {
		const dur = 0.1 + rnd() * 0.16;
		const amp = 0.15 + rnd() * 0.85;
		const f0 = 110 + rnd() * 90;
		let phase = 0;
		const start = Math.round(t * RATE);
		const len = Math.round(dur * RATE);
		for (let i = 0; i < len; i++) {
			const x = i / len;
			phase += (2 * Math.PI * f0 * (1 + 0.18 * (0.5 - x))) / RATE;
			const env = Math.sin(Math.PI * x) ** 1.5;
			pcm[start + i] += amp * env * (0.6 * Math.sin(phase) + 0.3 * Math.sin(2 * phase) + 0.15 * Math.sin(3 * phase));
		}
		t += dur + 0.02 + rnd() * 0.05;
	}
}

const data = new DataView(new ArrayBuffer(44 + pcm.length * 2));
const ascii = (at: number, s: string) => [...s].forEach((c, i) => data.setUint8(at + i, c.charCodeAt(0)));
ascii(0, 'RIFF');
data.setUint32(4, 36 + pcm.length * 2, true);
ascii(8, 'WAVEfmt ');
data.setUint32(16, 16, true); // fmt chunk size
data.setUint16(20, 1, true); // PCM
data.setUint16(22, 1, true); // mono
data.setUint32(24, RATE, true);
data.setUint32(28, RATE * 2, true); // byte rate
data.setUint16(32, 2, true); // block align
data.setUint16(34, 16, true); // bits per sample
ascii(36, 'data');
data.setUint32(40, pcm.length * 2, true);
pcm.forEach((v, i) => data.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, v)) * 32767), true));
await Bun.write(`${dir}/speech.wav`, data.buffer);

await Bun.write(
	`${dir}/clip.vtt`,
	'WEBVTT\n\n00:00.300 --> 00:02.400\nGuten Morgen!\n\n00:02.600 --> 00:05.400\nWie geht es Ihnen heute?\n',
);

if (Bun.which('ffmpeg')) {
	const ff = (...args: string[]) => {
		const r = Bun.spawnSync(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', ...args]);
		if (r.exitCode) throw new Error(r.stderr.toString());
	};
	ff(
		'-f', 'lavfi', '-i', `gradients=s=640x360:r=24:d=${SECONDS}:speed=0.015:n=3:c0=0x1e3a8a:c1=0x7c3aed:c2=0x0ea5e9:type=linear:seed=3`,
		'-i', `${dir}/speech.wav`,
		'-c:v', 'libx264', '-preset', 'slow', '-crf', '32', '-pix_fmt', 'yuv420p',
		'-c:a', 'aac', '-b:a', '32k', '-ar', '22050', '-shortest', '-movflags', '+faststart',
		`${dir}/clip.mp4`,
	);
	ff('-ss', '1.5', '-i', `${dir}/clip.mp4`, '-frames:v', '1', '-q:v', '6', `${dir}/poster.jpg`);
} else console.warn('ffmpeg not found: clip.mp4 / poster.jpg not generated');
