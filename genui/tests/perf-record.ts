// bun tests/perf-record.ts. Measure recordSteps alone, with the same synthetic
// session/update traffic on each run. The digest covers the entire replay.
import { recordSteps } from '../src/chat/record-read.ts';
import { chatStrings } from '../src/chat/strings.ts';

const options = { s: chatStrings('en'), names: new Set<string>(), now: 100_000 };
for (const incomplete of [false, true]) {
	const entries: unknown[] = [];
	const line = (from: string, msg: unknown) => entries.push({ t: entries.length, from, msg });
	const update = (update: unknown) => line('agent', { method: 'session/update', params: { update } });
	for (let turn = 0; turn < 400; turn++) {
		line('page', { method: 'session/prompt', params: { prompt: [{ type: 'text', text: `Review part ${turn}` }] } });
		for (let file = 0; file < 3; file++) {
			const toolCallId = `${turn}-${file}`;
			update({ sessionUpdate: 'tool_call', toolCallId, title: `Read ${file}.md`, status: 'pending' });
			if (!incomplete || file !== 0) update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'completed' });
		}
		for (let i = 0; i < 48; i++) update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' more words' } });
		line('agent', { result: { stopReason: 'end_turn' } });
	}
	const run = () => recordSteps(entries, options);
	for (let i = 0; i < 5; i++) run();
	const samples = Array.from({ length: 21 }, () => {
		const start = performance.now();
		run();
		return performance.now() - start;
	}).sort((a, b) => a - b);
	const digest = new Bun.CryptoHasher('sha256').update(JSON.stringify(run())).digest('hex');
	console.log({ incomplete, lines: entries.length, medianMs: samples[10], digest });
}
