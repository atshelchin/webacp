// Already split by the view. Time playlist preparation through the speech
// request, and all the way through the queue, with a zero-duration audio sink.
import { Sentences, Speaker } from '../src/chat/voice.ts';

if (process.argv.includes('--sentences')) {
	// Same cumulative replies and chunk boundaries for both checkouts. Include
	// empty emissions in the digest: emitting the right words late is a change.
	for (const [n, code] of [[100, false], [1000, false], [5000, false], [5000, true]] as const) {
		const chunks = Array.from({ length: n }, (_, i) => code && i % 37 === 0
			? '```js\nhidden!\n```\n' : i % 2 ? '这是第' + i + '个句子。' : 'This is sentence number ' + i + '. ');
		const full = chunks.join('');
		let end = 0;
		const replies = chunks.map(chunk => full.slice(0, end += chunk.length));
		const times: number[] = [];
		let digest = '';
		for (let run = 0; run < 4; run++) {
			const reader = new Sentences();
			const start = performance.now();
			const actual = replies.map((text, i) => reader.take(text, i === n - 1));
			if (run) times.push(performance.now() - start);
			const expected = chunks.map(chunk => chunk.startsWith('```') ? [] : [chunk.trim()]);
			if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error('unexpected spoken text or timing');
			digest = new Bun.CryptoHasher('sha256').update(JSON.stringify(actual)).digest('hex');
		}
		console.log({ n, code, splitMs: times.sort((a, b) => a - b)[1], digest });
	}
} else for (const n of [10, 100, 1000, 5000]) {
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
