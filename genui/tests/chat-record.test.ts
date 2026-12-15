// A conversation moved to another browser (src/chat/record.ts and the paths that use
// it): the person's words without what the page and the device inject, titles from
// records, records shaped as the device writes them for Claude Code
// (@agentclientprotocol/claude-agent-acp), blocks rebuilt to the revision the other
// browser had, the agent's replay read the same way. Synthetic records only.
import { describe, expect, test } from 'bun:test';
import { memoryBackend } from '../src/storage.ts';
import type { ConversationImpl } from '../src/chat/conversation.ts';
import { foldThread } from '../src/chat/fold.ts';
import { EVENT_NOTE, formatEvent } from '../src/chat/format.ts';
import { firstPromptGuide } from '../src/chat/instructions.ts';
import { recordSteps, recordTitle, replayEntries } from '../src/chat/record-read.ts';
import { isInjectedTitle, outline, readPrompt, stripInjected } from '../src/chat/record.ts';
import { chatStrings } from '../src/chat/strings.ts';
import { ALL_TOOLS } from '../src/chat/tools.ts';
import { memoryTranscripts } from '../src/chat/transcripts.ts';
import type { FormItem, Item } from '../src/chat/types.ts';
import { memoryPrefs } from '../src/chat/util.ts';
import { VOICE_PREAMBLE } from '../src/chat/voice.ts';
import { World, chatAgent, promptTitle } from './fake-relay.ts';
import { page, until } from './chat-kit.ts';

const s = chatStrings('en');
const names = new Set(ALL_TOOLS.map((t) => t.name));
const GUIDE = firstPromptGuide('GenUI Protocol v1. You build the user\'s UI by sending JSON documents and patches.', [{ topic: 'icons', title: 'Icons' }], 'Teach kindly.');
import { chatFixture } from './chat-fixture.ts';

const { stops } = chatFixture();

// ---- Records shaped like the device's (one line per message) -------------------------------------

let clock = 1_000_000;
let rpc = 100;
const text = (t: string) => ({ type: 'text', text: t });
const prompt = (blocks: unknown[], id = ++rpc) => ({ t: ++clock, from: 'page', agent: 'claude', msg: { jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: 'S', prompt: blocks } } });
const up = (u: Record<string, unknown>) => ({ t: ++clock, from: 'agent', agent: 'claude', msg: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'S', update: u } } });
const end = (id: number, stopReason = 'end_turn') => ({ t: ++clock, from: 'agent', agent: 'claude', msg: { jsonrpc: '2.0', id, result: { stopReason } } });
const say = (t: string) => up({ sessionUpdate: 'agent_message_chunk', content: text(t) });
const think = (t: string) => up({ sessionUpdate: 'agent_thought_chunk', content: text(t) });
const meta = (name: string, extra: Record<string, unknown> = {}) => ({ claudeCode: { toolName: name, ...extra } });

/** A page tool call as Claude Code reports it: empty input first, then streamed, then the result. */
function pageCall(id: string, name: string, args: Record<string, unknown>, result: string | null, status: 'completed' | 'failed' | null = 'completed') {
	const out = [up({ sessionUpdate: 'tool_call', toolCallId: id, title: `webacp: ${name}`, name: `mcp__webacp__${name}`, kind: 'other', status: 'pending', rawInput: {}, content: [], _meta: meta(`mcp__webacp__${name}`) })];
	const keys = Object.keys(args);
	for (let i = 1; i <= keys.length; i++) out.push(up({ sessionUpdate: 'tool_call_update', toolCallId: id, rawInput: Object.fromEntries(keys.slice(0, i).map((k) => [k, args[k]])), _meta: meta(`mcp__webacp__${name}`) }));
	if (status === 'completed' && result !== null) out.push(up({ sessionUpdate: 'tool_call_update', toolCallId: id, _meta: meta(`mcp__webacp__${name}`, { toolResponse: result }) }));
	if (status) out.push(up({ sessionUpdate: 'tool_call_update', toolCallId: id, status, content: [{ type: 'content', content: text(status === 'failed' ? `\`\`\`\n${result}\n\`\`\`` : (result ?? '')) }], rawOutput: result ?? '', _meta: meta(`mcp__webacp__${name}`) }));
	return out;
}

/** Claude Code's Write: a placeholder title, then the path; `done`: its end reported. */
function writeCall(id: string, path: string, done: boolean) {
	return [
		up({ sessionUpdate: 'tool_call', toolCallId: id, title: 'Preparing file…', name: 'Write', kind: 'edit', status: 'pending', rawInput: {}, content: [], locations: [], _meta: meta('Write') }),
		up({ sessionUpdate: 'tool_call_update', toolCallId: id, title: `Write ${path}`, rawInput: { file_path: path }, locations: [{ path }], _meta: meta('Write') }),
		up({ sessionUpdate: 'tool_call_update', toolCallId: id, rawInput: { file_path: path, content: 'x' }, content: [{ type: 'diff', path, oldText: null, newText: 'x' }], _meta: meta('Write') }),
		...(done ? [up({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', _meta: meta('Write') })] : []),
	];
}

const quizDoc = (id: string, icon = 'book-open') => ({
	version: 1,
	id,
	revision: 1,
	title: 'Quiz',
	state: { answer: '', feedback: '', step: 'intro' },
	root: {
		id: 'root',
		type: 'card',
		title: 'Translate',
		children: [
			{ id: 'icon', type: 'icon', name: icon },
			{ id: 'answer', type: 'input', bind: 'answer', label: 'Your answer' },
			{ id: 'check', type: 'button', text: 'Check', action: { type: 'dispatch', name: 'check_answer', label: 'Checked', payload: { answer: { bind: 'answer' } } } },
			{ id: 'feedback', type: 'text', text: { bind: 'feedback' } },
		],
	},
});
const applied = (doc: string, revision: number) => JSON.stringify({ document: doc, ok: true, revision });
const eventPrompt = (name: string, document: string, revision: number, label: string, state: Record<string, unknown>) => prompt([text(formatEvent({ type: 'event', name, document, revision, label, payload: {}, state }))]);

/** The lesson as it happened on the person's real computer, in synthetic words. */
function lessonRecord() {
	const first = prompt([text(GUIDE), text('Give me a ten minute lesson at my level')]);
	return [
		first,
		...pageCall('ask1', 'ui_ask', { title: 'Your level', message: 'A few questions', fields: [{ name: 'goal', label: 'Goal' }, { name: 'level', type: 'select', options: ['A2', 'B1'] }], submitLabel: 'Start' }, JSON.stringify({ goal: 'films', level: 'B1' })),
		// The page reloads mid-turn; "contine" goes to a reopened session whose Writes wait for a permission nobody gives.
		prompt([text('contine')]),
		...pageCall('r0', 'ui_render', { document: quizDoc('lesson') }, null, null),
		...writeCall('w1', 'migrations/001.sql', false),
		prompt([text('continue')]),
		think('Check what is saved.'),
		say('Here is your lesson.'),
		up({ sessionUpdate: 'plan', entries: [{ content: 'Warm up', status: 'completed' }, { content: 'Drill', status: 'pending' }] }),
		...pageCall('t1', 'set_conversation_title', { title: 'English lesson' }, 'Named it "English lesson".'),
		...pageCall('r1', 'ui_render', { document: quizDoc('lesson', 'no-such-icon') }, 'Not applied; the interface is unchanged. Fix these and send again:\n- root.children[0] (id "icon"): unknown icon', 'failed'),
		...pageCall('g1', 'ui_guide', { topic: 'icons' }, 'Icon names…'),
		...pageCall('r2', 'ui_render', { document: quizDoc('lesson') }, applied('lesson', 1)),
		say('Translate the sentence.'),
		end(rpc),
		eventPrompt('check_answer', 'lesson', 1, '', { answer: 'I learn', feedback: '', step: 'intro' }),
		...pageCall('p1', 'ui_patch', { patch: { type: 'patch', document: 'lesson', baseRevision: 1, operations: [{ op: 'setState', path: 'feedback', value: 'Correct' }] } }, applied('lesson', 2)),
		end(rpc),
		eventPrompt('check_answer', 'lesson', 2, 'Checked again', { answer: 'We eat', feedback: 'Correct', step: 'drill', gone: 1 }),
		...pageCall('p2', 'ui_patch', { patch: { type: 'patch', document: 'lesson', baseRevision: 2, operations: [{ op: 'setState', path: 'step', value: 'done' }] } }, applied('lesson', 3)),
		...pageCall('ask2', 'ui_ask', { title: 'Again?', options: ['Yes', 'No'] }, 'The person skipped the question without answering.'),
		end(rpc, 'cancelled'),
	];
}

describe('the person\'s words', () => {
	test('injected blocks are stripped whole, garbled ones never swallow the text', () => {
		expect(stripInjected('<webacp-context>\nrules\n</webacp-context>contine')).toBe('contine');
		expect(stripInjected(`${GUIDE}\n\nhi`)).toBe('hi');
		expect(stripInjected('hi\n\n<genui-context>{"document":"x"}</genui-context>')).toBe('hi');
		expect(stripInjected('<earlier-conversation agents="claude">\n<turn>…</turn></earlier-conversation>\nQ')).toBe('Q');
		expect(stripInjected('<genui-current-document>{"id":"x"}</genui-current-document>go')).toBe('go');
		expect(stripInjected(`${VOICE_PREAMBLE}`)).toBe('');
		expect(stripInjected(`${EVENT_NOTE}`)).toBe('');
		// Unclosed / stray / nested: only the tags go.
		expect(stripInjected('hello <genui-guide>my own words')).toBe('hello my own words');
		expect(stripInjected('</webacp-context>after')).toBe('after');
		expect(stripInjected('<GENUI-GUIDE>x</genui-guide>y')).toBe('y');
		expect(stripInjected('<genui-guide><genui-guide>a</genui-guide>b</genui-guide>tail')).toBe('btail');
		// Not ours: kept as text (rendered as text, never HTML).
		expect(stripInjected('<script>alert(1)</script> <genui-evil>x</genui-evil>')).toBe('<script>alert(1)</script> <genui-evil>x</genui-evil>');
		// Hostile sizes stay linear.
		const started = Date.now();
		expect(stripInjected('<genui-guide>x'.repeat(50_000)).length).toBe(50_000);
		expect(Date.now() - started).toBeLessThan(2000);
	});

	test('titles that are not the person\'s words', () => {
		for (const t of ['', '<genui-guide> GenUI Protocol v1. You build…', '<genui-current-document>{', '<genui-event>{', '<genui-context>', '<webacp-context> rules', '[Voice message, transcribed on this computer: «hi»]', `${EVENT_NOTE.slice(0, 80)}…`]) expect(isInjectedTitle(t)).toBe(true);
		for (const t of ['hi', '按我的水平上一节 10 分钟的课', 'Fix <b> tags']) expect(isInjectedTitle(t)).toBe(false);
	});

	test('a prompt: guide first (old pages) or last, an event with its label line, context, attachments, voice', () => {
		expect(readPrompt([text(GUIDE), text('hi')])).toEqual([{ kind: 'user', text: 'hi', attachments: [], voice: false }]);
		expect(readPrompt([text('hi'), text(GUIDE)])).toEqual([{ kind: 'user', text: 'hi', attachments: [], voice: false }]);
		const event = formatEvent({ type: 'event', name: 'go', document: 'd', revision: 3, label: 'Pressed go', state: { a: 1 } });
		expect(readPrompt([text('Pressed go'), text(event), text(GUIDE)])).toEqual([{ kind: 'action', event: { name: 'go', label: 'Pressed go', document: 'd', revision: 3, state: { a: 1 } } }]);
		const message = formatEvent({ type: 'event', name: '$message', document: 'd', revision: 2, payload: { text: 'typed' }, state: { a: 2 } });
		expect(readPrompt([text(message)])).toEqual([{ kind: 'user', text: 'typed', attachments: [], voice: false, state: { document: 'd', state: { a: 2 } } }]);
		const parts = readPrompt([
			text('look'),
			{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' },
			{ type: 'resource', resource: { uri: 'attachment:///notes%20a.md', text: '# hi' } },
			text('x\n'.repeat(30)),
			text('(The person attached the image b.png, but Claude Code does not take images.)'),
			text('Attached file n.txt:\n\nbody'),
			text('second message'),
		]);
		expect(parts.map((p) => (p.kind === 'user' ? [p.text, p.attachments.map((a) => `${a.kind}:${a.name}`)] : p.kind))).toEqual([
			['look', ['image:image', 'text:notes a.md', 'text:x', 'image:b.png', 'text:n.txt']],
			['second message', []],
		]);
		expect(readPrompt([text('[Voice message, transcribed on this computer: «three plus four»]\n(The recording is at /tmp/v.wav if you need to listen again; answer what they said, in the language they spoke.)'), text(VOICE_PREAMBLE)])).toEqual([{ kind: 'user', text: 'three plus four', attachments: [], voice: true }]);
		// WebACP 0.10: the label, then the words; and a recording in which nothing was heard.
		expect(readPrompt([text('[Voice message, transcribed on this computer] three plus four\nand five')])).toEqual([{ kind: 'user', text: 'three plus four\nand five', attachments: [], voice: true }]);
		expect(readPrompt([text('[The person sent a voice message; no speech was heard in it.]')])).toEqual([{ kind: 'user', text: '', attachments: [], voice: true }]);
		expect(readPrompt([text('He wrote "[Voice message, transcribed on this computer] x" in a note')])).toEqual([{ kind: 'user', text: 'He wrote "[Voice message, transcribed on this computer] x" in a note', attachments: [], voice: false }]);
		expect(readPrompt([{ type: 'audio', data: 'x' }])).toEqual([{ kind: 'user', text: '', attachments: [], voice: true }]);
		expect(readPrompt('junk')).toEqual([]);
		expect(readPrompt([null, 7, { type: 'text', text: 9 }])).toEqual([]);
	});
});

describe('a record → the thread and its blocks', () => {
	test('a shared long ID prefix cannot combine two files or their final states', () => {
		const prefix = 'x'.repeat(200);
		const entries = [...writeCall(prefix + '1', 'one.md', true), ...writeCall(prefix + '2', 'two.md', false)];
		const rows = recordSteps(entries, { s, names, now: clock }).flatMap(step =>
			step.op === 'push' && step.item.kind === 'tool' ? [[step.item.title, step.item.status]] : []);
		expect(rows).toEqual([['Write one.md', 'completed'], ['Write two.md', 'pending']]);
	});

	test('every item kind, tool rows with their final state, blocks only from calls that worked', () => {
		const steps = recordSteps(lessonRecord(), { s, names, now: clock });
		const items = steps.filter((x) => x.op === 'push').map((x: any) => x.item);
		const kinds = steps.map((x: any) => (x.op === 'push' ? x.item.kind : `#${x.op}`));
		expect(kinds).toEqual(['user', 'tool', '#ask', 'user', 'tool', 'tool', 'user', 'thought', 'agent', 'plan', 'tool', 'tool', 'tool', 'tool', '#render', 'agent', 'action', '#state', 'tool', '#patch', 'action', '#state', 'tool', '#patch', 'tool', '#ask', 'notice']);
		expect(items[0]).toEqual({ kind: 'user', text: 'Give me a ten minute lesson at my level' });
		const tools = items.filter((i: any) => i.kind === 'tool');
		expect(tools.map((t: any) => [t.callId, t.title, t.status, t.own ?? null])).toEqual([
			['ask1', 'webacp: ui_ask', 'completed', 'ui_ask'],
			['r0', 'webacp: ui_render', 'cancelled', 'ui_render'], // never ended; the next prompt came
			['w1', 'Write migrations/001.sql', 'cancelled', null], // waited for a permission nobody gave
			['t1', 'webacp: set_conversation_title', 'completed', 'set_conversation_title'],
			['r1', 'webacp: ui_render', 'failed', 'ui_render'],
			['g1', 'webacp: ui_guide', 'completed', 'ui_guide'],
			['r2', 'webacp: ui_render', 'completed', 'ui_render'],
			['p1', 'webacp: ui_patch', 'completed', 'ui_patch'],
			['p2', 'webacp: ui_patch', 'completed', 'ui_patch'],
			['ask2', 'webacp: ui_ask', 'completed', 'ui_ask'],
		]);
		expect(tools[2].toolKind).toBe('edit');
		expect(tools[2].content).toEqual([{ type: 'diff', path: 'migrations/001.sql', oldText: null, newText: 'x' }]);
		// The final input, not the empty or partial early ones.
		expect((tools[0].rawInput as any).submitLabel).toBe('Start');
		const render = steps.find((x) => x.op === 'render') as any;
		expect(render.document.root.children[0].name).toBe('book-open');
		expect(steps.filter((x) => x.op === 'patch').map((x: any) => x.patch.baseRevision)).toEqual([1, 2]);
		const asks = steps.filter((x) => x.op === 'ask') as any[];
		expect(asks[0].values).toEqual({ goal: 'films', level: 'B1' });
		expect(asks[1].values).toBeNull(); // skipped
		const actions = items.filter((i: any) => i.kind === 'action');
		expect(actions.map((a: any) => [a.label, a.name, a.documentId])).toEqual([
			[null, 'check_answer', 'lesson'], // an empty label shows the name
			['Checked again', 'check_answer', 'lesson'],
		]);
		expect(items.find((i: any) => i.kind === 'thought')).toMatchObject({ text: 'Check what is saved.', ended: expect.any(Number) });
		expect(items.at(-1)).toEqual({ kind: 'notice', text: 'Stopped.', tone: 'info' });
		expect(JSON.stringify(items)).not.toContain('genui-');
		// Folded for the thread by the same rule as a live one (src/chat/fold.ts): the first event was
		// answered by a patch only (no row); the second ended with a notice (an origin line, then it).
		const rows = foldThread(items.map((i: any, k: number) => ({ ...i, id: k + 1 })));
		expect(rows.slice(-3).map((r) => (r.kind === 'item' ? r.item.kind : `↳${r.action.label ?? r.action.name}:${r.steps.length}`))).toEqual(['agent', '↳Checked again:2', 'notice']);
	});

	test('a voice message the device saved for the agent (0.8 "saved at" note) or sent as audio: a voice row the agent transcribes, never an empty one', () => {
		const note = '[The person sent a voice message instead of typing. It is saved at /tmp/webacp/voice/voice-1.wav (audio/wav). Transcribe it locally and treat the words as what they said to you.]';
		const items = recordSteps([prompt([text(note)]), say('Heard you.'), end(rpc), prompt([{ type: 'audio', mimeType: 'audio/wav', data: 'UklGRg==' }]), end(rpc), prompt([text('typed')])], { s, names, now: clock })
			.filter((x) => x.op === 'push')
			.map((x: any) => x.item)
			.filter((i: any) => i.kind === 'user');
		expect(items).toEqual([
			{ kind: 'user', text: '', audio: { url: '', seconds: 0 }, heard: 'agent' },
			{ kind: 'user', text: '', audio: { url: '', seconds: 0 }, heard: 'agent' },
			{ kind: 'user', text: 'typed' },
		]);
	});

	test('unfinished calls share one backwards scan even when no answer has arrived', () => {
		let reads = 0;
		const entries = Array.from({ length: 200 }, (_, i) => {
			const line = up({ sessionUpdate: 'tool_call', toolCallId: String(i), title: 'read', status: 'pending' });
			const method = line.msg.method;
			return { ...line, msg: { ...line.msg, get method() { reads++; return method; } } };
		});
		const steps = recordSteps(entries, { s, names, now: clock });
		expect(steps.filter((step) => step.op === 'push' && step.item.kind === 'tool')).toHaveLength(200);
		expect(reads).toBeLessThan(10 * entries.length);
	});

	test('only a turn boundary after the last tool update stops an unfinished call', () => {
		const entries: unknown[] = [
			...writeCall('first', 'a', false),
			...writeCall('late', 'b', false),
			...writeCall('done', 'c', true),
		];
		const statuses = () => recordSteps(entries, { s, names, now: clock })
			.flatMap((step) => step.op === 'push' && step.item.kind === 'tool' ? [step.item.status] : []);
		expect(statuses()).toEqual(['pending', 'pending', 'completed']);
		entries.push(end(rpc), up({ sessionUpdate: 'tool_call_update', toolCallId: 'late', status: 'in_progress' }));
		expect(statuses()).toEqual(['cancelled', 'in_progress', 'completed']);
		entries.push(prompt([text('Next')]), ...writeCall('live', 'd', false));
		expect(statuses()).toEqual(['cancelled', 'cancelled', 'completed', 'pending']);
	});

	test('a record still being written: its last call keeps running; an old one is stopped; garbage is skipped', () => {
		const live = [prompt([text('go')]), ...writeCall('w9', 'a.md', false)];
		const fresh = recordSteps(live, { s, names, now: clock + 1000 }).filter((x: any) => x.op === 'push' && x.item.kind === 'tool');
		expect((fresh[0] as any).item.status).toBe('pending');
		const old = recordSteps(live, { s, names, now: clock + 11 * 60_000 }).filter((x: any) => x.op === 'push' && x.item.kind === 'tool');
		expect((old[0] as any).item.status).toBe('cancelled');
		const junk = [null, 'x', { from: 'agent', msg: 7 }, { from: 'page', msg: { method: 'session/prompt', params: { prompt: 'no' } } }, up({ sessionUpdate: 'tool_call_update', toolCallId: 'nobody', status: 'completed' }), up({ sessionUpdate: 'usage_update' }), up({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/svg+xml', data: 'x' } })];
		expect(recordSteps(junk, { s, names, now: clock })).toEqual([]);
		expect(recordSteps('nope', { s, names, now: clock })).toEqual([]);
	});

	test('titles: the person\'s first words (not the guide), a UI event\'s label, the agent\'s last completed title; none without a prompt', () => {
		const lesson = recordTitle(lessonRecord(), { s, names });
		expect(lesson.title).toBe('Give me a ten minute lesson at my level');
		expect(lesson.agent?.title).toBe('English lesson');
		const event = formatEvent({ type: 'event', name: 'start', document: 'home', revision: 1, label: 'Started the tour' });
		expect(recordTitle([prompt([text('Started the tour'), text(event), text(GUIDE)])], { s, names }).title).toBe('Started the tour');
		expect(recordTitle([prompt([text(GUIDE), text(event)])], { s, names }).title).toBe('Started the tour');
		expect(recordTitle([up({ sessionUpdate: 'config_option_update', configOptions: [] })], { s, names }).title).toBeNull();
		// Locked by the person, or failed: not the agent's title.
		const locked = [prompt([text('hi')]), ...pageCall('t2', 'set_conversation_title', { title: 'Mine' }, 'The person named this conversation; their title stays.')];
		expect(recordTitle(locked, { s, names }).agent).toBeUndefined();
		expect(recordTitle([prompt([text('hi')]), ...pageCall('t3', 'set_conversation_title', { title: 'A' }, null, 'failed')], { s, names }).agent).toBeUndefined();
		// The device's own title for the new first prompt is the person's text.
		expect(promptTitle({ params: { prompt: [text('  Give me\n a lesson  '), text(GUIDE)] } })).toBe('Give me a lesson');
		expect(promptTitle({ params: { prompt: [text(GUIDE), text('hi')] } }).startsWith('<genui-guide>')).toBe(true);
	});

	test('an agent\'s replay: the chunks of one turn joined, then read like a record (the device\'s context and the guide gone)', () => {
		const updates = [
			{ sessionUpdate: 'user_message_chunk', content: text('<webacp-context>\nrules\n</webacp-context>') },
			{ sessionUpdate: 'user_message_chunk', content: text(GUIDE) },
			{ sessionUpdate: 'user_message_chunk', content: text('contine') },
			{ sessionUpdate: 'tool_call', toolCallId: 'x', title: 'mcp__webacp__ui_render', kind: 'other', status: 'completed', rawInput: { document: quizDoc('q') } },
			{ sessionUpdate: 'agent_message_chunk', content: text('ok') },
		];
		const steps = recordSteps(replayEntries(updates, clock), { s, names, now: clock });
		expect(steps.map((x: any) => (x.op === 'push' ? [x.item.kind, x.item.text ?? x.item.title] : x.op))).toEqual([['user', 'contine'], ['tool', 'mcp__webacp__ui_render'], 'render', ['agent', 'ok']]);
	});
});

// ---- Two browsers, one computer ------------------------------------------------------------------

const tool = (name: string, args: unknown) => `!claude ${name} ${JSON.stringify(args)}`;

/** A browser paired with `world`'s computer (its own key, storage and transcripts). */
async function browser(world: World, o: Parameters<typeof page>[2] = {}) {
	const kv = memoryBackend();
	await world.paired(kv);
	const p = page(world, kv, { prefs: memoryPrefs(), session: memoryPrefs(), transcripts: memoryTranscripts(), ...o });
	stops.push(() => p.hub.stop());
	return { ...p, kv };
}

/** Conversation in browser A: a rich reply, a block, a submit and a patch, a question answered, a title. */
async function converse(world: World) {
	const a = await browser(world);
	await a.hub.start();
	const c = a.hub.current.peek() as ConversationImpl;
	await until(() => c.phase.peek() === 'ready', 'A ready');
	await c.send(['Teach me German please', '!think The person wants a lesson.', `!say # Lesson\n\n| a | b |\n| --- | --- |\n| 1 | 2 |`, tool('set_conversation_title', { title: 'German drill' }), tool('ui_render', { document: quizDoc('quiz') }), '!say Translate it.'].join('\n'));
	a.surfaces().set('quiz', 'answer', 'I learn every day');
	expect(a.surfaces().dispatch('quiz', 'check_answer', { answer: 'I learn every day' }, 'Checked “I learn every day”')).toBe(true);
	await until(() => !c.busy.peek() && c.items.peek().some((i) => i.kind === 'action'), 'event answered');
	void c.send([tool('ui_patch', { patch: { type: 'patch', document: 'quiz', baseRevision: 1, operations: [{ op: 'setState', path: 'feedback', value: 'Correct!' }, { op: 'setProps', id: 'check', props: { text: 'Next' } }] } }), tool('ui_ask', { title: 'Go on?', options: ['Yes', 'Later'] })].join('\n'));
	await until(() => c.items.peek().some((i) => i.kind === 'form' && i.values === undefined), 'question shown');
	const form = c.items.peek().find((i): i is FormItem => i.kind === 'form')!;
	a.surfaces().dispatch(form.documentId, 'ask_submit', { choice: 'Yes' });
	await until(() => !c.busy.peek(), 'turn over');
	await c.flush();
	return { a, c };
}

const titles = (h: { hub: { history: { peek(): { title: string }[] } } }) => h.hub.history.peek().map((e) => e.title);
const normal = (items: readonly Item[]) => JSON.parse(JSON.stringify(outline(items)).replace(/"ask-\d+"/g, '"ask"'));

describe('another browser, the same computer', () => {
	test('the same list and the same conversation, rebuilt from the record; going on there patches the same block', async () => {
		const world = await new World().local();
		const state = chatAgent(world);
		const { a, c } = await converse(world);
		const id = c.sessionId.peek();
		// The device's own title: the person's words (the guide went last).
		expect(world.recorder!.index.find((e) => e.sessionId === id)?.title.startsWith('Teach me German please !think')).toBe(true);
		// Browser A, reopened from its kept copy.
		await c.reset();
		await until(() => c.phase.peek() === 'ready');
		await a.hub.openHistory(id);
		await until(() => c.items.peek().length > 5, 'A reopened');
		const keptA = normal(c.items.peek());
		const docA = a.surfaces().snapshotOf('quiz');
		// Browser B: another key, nothing kept.
		const b = await browser(world);
		await b.hub.start();
		await until(() => b.hub.history.peek()[0]?.title === 'German drill', 'B titled by the record');
		expect(titles(b)).toEqual(titles(a));
		expect(b.hub.history.peek()[0]).toMatchObject({ titleBy: 'agent' });
		const d = b.hub.current.peek() as ConversationImpl;
		await until(() => d.phase.peek() === 'ready');
		const loads = state.loads.length;
		await b.hub.openHistory(id);
		await until(() => d.items.peek().some((i) => i.kind === 'form'), 'B shows it');
		expect(normal(d.items.peek())).toEqual(keptA);
		const docB = b.surfaces().snapshotOf('quiz')!;
		expect([docB.revision, docB.state]).toEqual([docA!.revision, docA!.state]);
		expect(docB.state).toMatchObject({ answer: 'I learn every day', feedback: 'Correct!' });
		expect(JSON.stringify(d.items.peek().filter((i) => i.kind === 'user'))).not.toMatch(/genui-guide|webacp-context|<genui-/);
		// The agent comes back behind it (session/load, replay hidden); the next patch fits the rebuilt block.
		await until(() => state.loads.length === loads + 1 && d.phase.peek() === 'ready', 'B reopened its agent');
		const before = d.items.peek().length;
		await d.send(tool('ui_patch', { patch: { type: 'patch', document: 'quiz', baseRevision: docB.revision, operations: [{ op: 'setState', path: 'feedback', value: 'From B' }] } }));
		expect(state.toolResults.at(-1)?.structuredContent).toMatchObject({ ok: true, revision: docB.revision + 1 });
		expect(b.surfaces().snapshotOf('quiz')?.state.feedback).toBe('From B');
		expect(d.items.peek().slice(0, before).map((i) => i.kind)).toEqual(normal(d.items.peek()).slice(0, before).map((i: any) => i.kind));
		expect(d.sessionId.peek()).toBe(id); // B went on in the same session
		expect(state.news.some((n) => n._meta?.webacp?.continues)).toBe(false);
		// A's next look at the list brings it up as just used.
		const updated = world.recorder!.index.find((e) => e.sessionId === id)!.updated;
		await a.hub.loadRecorded(c);
		expect(a.hub.history.peek().find((e) => e.sessionId === id)?.updated).toBe(updated);
	});

	test('a click before the connection is up still shows the record (not the agent\'s replay)', async () => {
		const world = await new World().local();
		const state = chatAgent(world);
		const { c } = await converse(world);
		const id = c.sessionId.peek();
		const entries = world.recorder!.list();
		const prefs = memoryPrefs();
		// The list as an earlier visit of this browser left it.
		const b = await browser(world, { prefs });
		await b.hub.start();
		await until(() => b.hub.history.peek().length === 1);
		b.hub.stop();
		// A slow connection: the list is on screen before the computer answers.
		const verify = world.verify.bind(world);
		world.verify = async (...args) => (await Bun.sleep(150), verify(...args));
		const again = page(world, b.kv, { prefs, session: memoryPrefs(), transcripts: memoryTranscripts() });
		stops.push(() => again.hub.stop());
		const started = again.hub.start();
		const d = again.hub.current.peek() as ConversationImpl;
		await until(() => again.hub.history.peek().length === 1, 'the list kept here');
		expect(d.status.peek()).not.toBe('online'); // the person clicks before the connection is up
		// When the agent is asked to reopen it (behind the conversation), it is already on screen.
		const shownAtLoad: number[] = [];
		const load = world.handlers['session/load']!;
		world.handlers['session/load'] = (p, conn, m) => (shownAtLoad.push(d.items.peek().length), load(p, conn, m));
		const opening = again.hub.openHistory(id);
		await started;
		await opening;
		await until(() => d.items.peek().some((i) => i.kind === 'form'), 'shown from the record');
		await until(() => shownAtLoad.length === 1, 'its agent reopened behind it');
		expect(shownAtLoad[0]).toBeGreaterThan(0);
		expect(d.items.peek().filter((i) => i.kind === 'notice')).toEqual([]);
		expect(d.items.peek()[0]).toMatchObject({ kind: 'user', text: expect.stringContaining('Teach me German please') });
		expect(entries.length).toBe(1);
		expect(state.loads.length).toBe(1);
	});

	test('a session made ready but never written in is not listed; an old guide-first title is fixed from the record, once', async () => {
		const world = await new World().local();
		chatAgent(world);
		const rec = world.recorder!;
		// An old page's conversation: the guide first, so the device titled it with the guide.
		rec.begin('old1', 'claude');
		rec.pageSaid({ id: 1, method: 'session/prompt', params: { sessionId: 'old1', prompt: [text(GUIDE), text('按我的水平上一节课')] } });
		rec.agentSaid({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'old1', update: { sessionUpdate: 'agent_message_chunk', content: text('好的') } } });
		rec.agentSaid({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } });
		rec.begin('warm', 'claude'); // made ready, never written in: no file
		rec.begin('quiet', 'claude');
		rec.agentSaid({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'quiet', update: { sessionUpdate: 'config_option_update', configOptions: [] } } }); // a file, no prompt
		expect(rec.list().map((e) => [e.sessionId, e.title.slice(0, 13)]).sort()).toEqual([
			['old1', '<genui-guide>'],
			['quiet', ''],
		]);
		const prefs = memoryPrefs();
		const b = await browser(world, { prefs });
		let reads = 0;
		const read = world.handlers['_webacp/conversations/read']!;
		world.handlers['_webacp/conversations/read'] = (p, conn, m) => (reads++, read(p, conn, m));
		await b.hub.start();
		await until(() => b.hub.history.peek()[0]?.title === '按我的水平上一节课', 'fixed from the record');
		await Bun.sleep(30);
		expect(titles(b)).toEqual(['按我的水平上一节课']); // "quiet" read and found empty: not listed
		expect(reads).toBe(2);
		await b.hub.loadRecorded(b.hub.current.peek() as ConversationImpl);
		await Bun.sleep(30);
		expect(reads).toBe(2); // cached per conversation and change
		rec.pageSaid({ id: 2, method: 'session/prompt', params: { sessionId: 'old1', prompt: [text('more')] } });
		await b.hub.loadRecorded(b.hub.current.peek() as ConversationImpl);
		await until(() => reads === 3, 'read again after a change');
		expect(titles(b)).toEqual(['按我的水平上一节课']);
	});

	test('no record (a device without app folders): the agent\'s replay is shown through the same reading', async () => {
		const world = await new World().local();
		const state = chatAgent(world, { workspace: false });
		const a = await browser(world);
		await a.hub.start();
		const c = a.hub.current.peek() as ConversationImpl;
		await until(() => c.phase.peek() === 'ready');
		await c.send(`hello there\n${tool('ui_render', { document: quizDoc('quiz') })}`);
		const entry = a.hub.history.peek()[0]!;
		const b = await browser(world);
		await b.hub.start();
		const d = b.hub.current.peek() as ConversationImpl;
		await until(() => d.phase.peek() === 'ready');
		b.hub.commitHistory([entry]);
		await b.hub.openHistory(entry.sessionId);
		await until(() => state.loads.length === 1 && d.items.peek().some((i) => i.kind === 'ui'), 'replayed');
		const user = d.items.peek()[0]!;
		expect(user).toMatchObject({ kind: 'user' });
		expect((user as any).text.startsWith('hello there')).toBe(true);
		expect(JSON.stringify(d.items.peek())).not.toMatch(/webacp-context|genui-guide/);
		expect(b.surfaces().snapshotOf('quiz')?.revision).toBe(1);
	});
});
