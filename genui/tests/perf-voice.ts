// Already split by the view. Time playlist preparation through the speech
// request, and all the way through the queue, with a zero-duration audio sink.
import { Speaker } from '../src/chat/voice.ts';

for (const n of [10, 100, 1000, 5000]) {
	const segments = Array.from({ length: n }, (_, index) => index % 2
		? { text: '现在读到第' + index + '句，接下来请听下一段。', lang: 'zh-CN' }
		: { text: 'The next paragraph starts with sentence number ' + index + '.', lang: 'en-US' });
	const digest = new Bun.CryptoHasher('sha256');
	const start: number[] = [], jump: number[] = [], all: number[] = [];
	for (let run = 0; run < 12; run++) {
		for (const at of [0, n - 1]) {
			const spoken: { text: string; lang?: string }[] = [];
			const speaker = new Speaker({
				async play() { throw new Error('unexpected clip'); },
				async speak(text, lang, options) {
					options?.onstart?.({ name: 'synthetic', boundaries: false });
					spoken.push({ text, lang });
				},
				stop() {}, unlock() {},
			}, { frame: () => () => {} });
			const before = performance.now();
			speaker.load(segments);
			const finished = new Promise<void>(resolve => {
				speaker.onstate = s => { if (s.status === 'idle' && !s.count) resolve(); };
			});
			speaker.play(at);
			const first = performance.now();
			if (spoken[0]?.text !== segments[at]!.text) throw new Error('wrong starting sentence');
			await finished;
			const end = performance.now();
			if (run >= 3) {
				(at ? jump : start).push(first - before);
				if (!at) all.push(end - before);
			}
			const actual = JSON.stringify(spoken);
			if (actual !== JSON.stringify(segments.slice(at))) throw new Error('speech changed');
			digest.update(actual);
		}
	}
	const median = (ms: number[]) => ms.sort((a, b) => a - b)[4];
	console.log({ n, startMs: median(start), jumpMs: median(jump), allMs: median(all), digest: digest.digest('hex') });
}
