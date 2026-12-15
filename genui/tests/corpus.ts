// The evaluation corpus for the agent-facing guide and the lenient validation: realistic
// documents (tests/docs, the gallery, screens shaped like the examples' sessions) and the
// mistakes agents really make (from a recorded lesson's rejected render: an icon name that
// does not exist; plus wrong enum values, unknown props, missing ids…). A deterministic proxy
// for "can an agent produce a valid document from the guide on the first try": there is no
// model in the test environment.
import gallery from './gallery.json';

type Doc = Record<string, unknown>;
export type Expect = 'clean' | 'warn' | 'reject';
export interface CorpusItem {
	name: string;
	/** A document (ui_render) or, with `patch`, a patch applied to `doc`. */
	doc: Doc;
	patch?: Doc;
	/** What the lenient page does with it. */
	expect: Expect;
	/** A typical agent mistake (vs. a valid document). */
	mistake?: boolean;
}

const docs = ['algo', 'codes', 'figures', 'rich', 'sample', 'widget'];
const loaded = await Promise.all(docs.map(async (d) => [d, await Bun.file(`${import.meta.dir}/docs/${d}.json`).json()] as const));

const doc = (id: string, root: Doc, state: Doc = {}): Doc => ({ version: 1, id, revision: 1, state, root });
const col = (id: string, children: Doc[], extra: Doc = {}): Doc => ({ id, type: 'column', ...extra, children });

/** A lesson screen shaped like the recorded one: 10 KB of cards, tasks, alerts and buttons. */
export function lesson(icon = 'book-open', tasks = 4): Doc {
	const task = (n: number): Doc => ({
		id: `t${n}`,
		type: 'card',
		title: `Task ${n}`,
		description: 'Read, then answer in English.',
		visible: { eq: [{ bind: 'step' }, n] },
		children: [
			{ id: `t${n}-q`, type: 'markdown', text: `**Question ${n}.** Translate the sentence into English and use the new word in it.` },
			n % 2
				? { id: `t${n}-a`, type: 'radio', bind: `a${n}`, label: 'Choose one', options: ['It is boring', 'It is exciting', 'It is short'], inline: false }
				: { id: `t${n}-a`, type: 'textarea', bind: `a${n}`, placeholder: 'Your answer…', rows: 3 },
			{ id: `t${n}-fb`, type: 'alert', tone: 'success', title: 'Feedback', text: { bind: `fb${n}` }, visible: { bind: `fb${n}` } },
			{
				id: `t${n}-row`,
				type: 'row',
				justify: 'between',
				children: [
					{ id: `t${n}-hint`, type: 'button', text: 'Hint', variant: 'ghost', icon: 'info', action: { type: 'toggle', path: `hint${n}` } },
					{ id: `t${n}-check`, type: 'button', text: 'Check', icon: 'check', action: { type: 'dispatch', name: 'check_task', payload: { task: n, answer: { bind: `a${n}` } }, label: { text: `Checked task ${n}` } } },
				],
			},
		],
	});
	return doc(
		'lesson',
		col('root', [
			{ id: 'head', type: 'row', justify: 'between', children: [{ id: 'title', type: 'heading', text: 'Lesson: talking about shows', level: 2 }, { id: 'lvl', type: 'badge', text: 'B1', tone: 'primary', icon }] },
			{ id: 'prog', type: 'progress', value: { bind: 'progress' }, label: 'Progress' },
			{
				id: 'words',
				type: 'section',
				label: 'New words',
				children: [{ id: 'wl', type: 'list', items: [{ title: 'hooked', description: 'cannot stop watching' }, { title: 'spoiler', description: 'tells the ending' }, { title: 'cliffhanger', description: 'an open ending' }] }],
			},
			...Array.from({ length: tasks }, (_, i) => task(i + 1)),
			{
				id: 'wrap',
				type: 'card',
				title: 'Wrap-up',
				visible: { gt: [{ bind: 'step' }, tasks] },
				children: [
					{ id: 'stats', type: 'grid', columns: 3, children: [{ id: 's1', type: 'statistic', label: 'Correct', value: { text: '{correct}/{total}' }, icon: 'circle-check' }, { id: 's2', type: 'statistic', label: 'New words', value: '3' }, { id: 's3', type: 'statistic', label: 'Minutes', value: '10' }] },
					{ id: 'next', type: 'button', text: 'Next lesson', action: { type: 'call', capability: 'chat.new', params: { message: 'Start my next lesson' } } },
				],
			},
		]),
		{ step: 1, progress: 0, correct: 0, total: tasks, ...Object.fromEntries(Array.from({ length: tasks }, (_, i) => [`a${i + 1}`, ''])) },
	);
}

export function quiz(questions = 5): Doc {
	return doc(
		'quiz',
		col('root', [
			{ id: 'h', type: 'heading', text: 'Quick quiz' },
			{ id: 'p', type: 'progress', value: { calc: 'done/total' }, tone: 'primary' },
			...Array.from({ length: questions }, (_, i) => ({ id: `q${i}`, type: 'radio', bind: `answers.q${i}`, label: `Question ${i + 1}`, options: [{ value: 'a', label: 'First' }, { value: 'b', label: 'Second' }, { value: 'c', label: 'Third' }] })),
			{ id: 'submit', type: 'button', text: 'Submit', variant: 'primary', action: { type: 'dispatch', name: 'submit_quiz', label: 'Submitted the quiz' } },
		]),
		{ answers: Object.fromEntries(Array.from({ length: questions }, (_, i) => [`q${i}`, null])), done: 0, total: questions },
	);
}

export function dashboard(rows = 8): Doc {
	return doc(
		'dash',
		col('root', [
			{ id: 'stats', type: 'grid', children: [{ id: 'rev', type: 'statistic', label: 'Revenue', value: '$12,400', change: '+8%', trend: 'up' }, { id: 'ord', type: 'statistic', label: 'Orders', value: '312', change: '-2%', trend: 'down' }] },
			{
				id: 'filters',
				type: 'form',
				submit: { type: 'dispatch', name: 'filter', payload: { from: { bind: 'f.from' }, region: { bind: 'f.region' } }, label: 'Filtered the orders' },
				children: [
					{ id: 'from', type: 'input', bind: 'f.from', label: 'From', inputType: 'date' },
					{ id: 'region', type: 'select', bind: 'f.region', label: 'Region', options: ['EU', 'US', 'APAC'], placeholder: 'Any' },
					{ id: 'only', type: 'checkbox', bind: 'f.open', label: 'Open orders only' },
					{ id: 'go', type: 'button', text: 'Apply', submit: true },
				],
			},
			{ id: 'orders', type: 'table', columns: [{ key: 'id', label: 'Order' }, { key: 'region', label: 'Region' }, { key: 'total', label: 'Total', align: 'end' }], rows: { bind: 'rows' }, filter: true },
			{ id: 'trend', type: 'chart', kind: 'line', categories: ['Mon', 'Tue', 'Wed'], series: [{ name: 'Orders', data: [40, 52, 47] }], title: 'This week' },
		]),
		{ f: { from: '', region: null, open: false }, rows: Array.from({ length: rows }, (_, i) => ({ id: `#${1000 + i}`, region: ['EU', 'US', 'APAC'][i % 3]!, total: `$${(i + 1) * 37}` })) },
	);
}

export function settings(): Doc {
	return doc(
		'settings',
		{
			id: 'root',
			type: 'tabs',
			bind: 'tab',
			children: [
				{ id: 'general', type: 'tab', label: 'General', children: [{ id: 'name', type: 'input', bind: 'name', label: 'Name', required: true }, { id: 'dark', type: 'switch', bind: 'dark', label: 'Dark mode' }, { id: 'vol', type: 'slider', bind: 'volume', label: 'Volume', min: 0, max: 10 }] },
				{ id: 'about', type: 'tab', label: 'About', children: [{ id: 'acc', type: 'accordion', children: [{ id: 'faq1', type: 'section', label: 'What is this?', children: [{ id: 'faq1t', type: 'text', text: 'A settings panel.' }] }] }, { id: 'img', type: 'image', src: 'https://example.com/a.png', alt: 'Logo', ratio: 'square' }] },
			],
		},
		{ tab: 'general', name: '', dark: false, volume: 5 },
	);
}

// ---- Mistakes (each one detail wrong) ----------------------------------------------------------

function mutate(base: Doc, find: string, change: (node: Doc) => void): Doc {
	const copy = structuredClone(base);
	const walk = (n: Doc): boolean => {
		if (n.id === find) return change(n), true;
		return ((n.children as Doc[] | undefined) ?? []).some(walk);
	};
	if (!walk(copy.root as Doc)) throw new Error(`corpus: no node ${find}`);
	return copy;
}

export const CORPUS: CorpusItem[] = [
	...loaded.map(([name, d]) => ({ name: `docs/${name}`, doc: d as Doc, expect: 'clean' as const })),
	{ name: 'gallery', doc: gallery as unknown as Doc, expect: 'clean' },
	{ name: 'lesson', doc: lesson(), expect: 'clean' },
	{ name: 'lesson (6 tasks)', doc: lesson('book-open', 6), expect: 'clean' },
	{ name: 'quiz', doc: quiz(), expect: 'clean' },
	{ name: 'dashboard', doc: dashboard(), expect: 'clean' },
	{ name: 'settings', doc: settings(), expect: 'clean' },
	// The recorded rejection: an icon name that does not exist on an optional icon prop.
	{ name: 'badge icon "gradcap"', doc: lesson('gradcap'), expect: 'warn', mistake: true },
	{ name: 'button icon "help"', doc: mutate(lesson(), 't1-hint', (n) => (n.icon = 'help')), expect: 'warn', mistake: true },
	{ name: 'statistic icon "trophy-star"', doc: mutate(lesson(), 's1', (n) => (n.icon = 'trophy-star')), expect: 'warn', mistake: true },
	{ name: 'button variant "outline"', doc: mutate(lesson(), 't1-hint', (n) => (n.variant = 'outline')), expect: 'warn', mistake: true },
	{ name: 'alert tone "danger"', doc: mutate(lesson(), 't1-fb', (n) => (n.tone = 'danger')), expect: 'warn', mistake: true },
	{ name: 'text tone "secondary"', doc: mutate(settings(), 'faq1t', (n) => (n.tone = 'secondary')), expect: 'warn', mistake: true },
	{ name: 'heading level 5', doc: mutate(lesson(), 'title', (n) => (n.level = 5)), expect: 'warn', mistake: true },
	{ name: 'grid columns 8', doc: mutate(lesson(), 'stats', (n) => (n.columns = 8)), expect: 'warn', mistake: true },
	{ name: 'progress value 50 (meant %)', doc: mutate(lesson(), 'prog', (n) => (n.value = 50)), expect: 'warn', mistake: true },
	{ name: 'textarea rows "3"', doc: mutate(lesson(), 't2-a', (n) => (n.rows = '3')), expect: 'warn', mistake: true },
	{ name: 'radio inline "yes"', doc: mutate(lesson(), 't1-a', (n) => (n.inline = 'yes')), expect: 'warn', mistake: true },
	{ name: 'unknown prop "color" on button', doc: mutate(lesson(), 't1-check', (n) => (n.color = 'green')), expect: 'warn', mistake: true },
	{ name: 'unknown prop "subtitle" on card', doc: mutate(lesson(), 't1', (n) => (n.subtitle = 'Warm-up')), expect: 'warn', mistake: true },
	{ name: 'unknown prop "style" on column', doc: mutate(quiz(), 'root', (n) => (n.style = { padding: 8 })), expect: 'warn', mistake: true },
	{ name: 'unknown prop "onClick" on button', doc: mutate(quiz(), 'submit', (n) => (n.onClick = 'submit()')), expect: 'warn', mistake: true },
	{ name: 'table align typo in props', doc: mutate(dashboard(), 'orders', (n) => (n.striped = true)), expect: 'warn', mistake: true },
	{ name: 'chart kind "column"', doc: mutate(dashboard(), 'trend', (n) => (n.kind = 'column')), expect: 'warn', mistake: true },
	// Still rejected: structure, required props, safety.
	{ name: 'missing id', doc: mutate(quiz(), 'h', (n) => delete n.id), expect: 'reject', mistake: true },
	{ name: 'duplicate id', doc: mutate(quiz(), 'h', (n) => (n.id = 'p')), expect: 'reject', mistake: true },
	{ name: 'missing required text', doc: mutate(quiz(), 'h', (n) => delete n.text), expect: 'reject', mistake: true },
	{ name: 'misspelt required "lable"', doc: mutate(settings(), 'general', (n) => ((n.lable = n.label), delete n.label)), expect: 'reject', mistake: true },
	{ name: 'icon node name "gradcap" (required)', doc: mutate(quiz(), 'h', (n) => ((n.type = 'icon'), (n.name = 'gradcap'), delete n.text)), expect: 'reject', mistake: true },
	{ name: 'javascript: image url', doc: mutate(settings(), 'img', (n) => (n.src = 'javascript:alert(1)')), expect: 'reject', mistake: true },
	{ name: 'http: image url', doc: mutate(settings(), 'img', (n) => (n.src = 'http://example.com/a.png')), expect: 'reject', mistake: true },
	{ name: 'unknown action type', doc: mutate(quiz(), 'submit', (n) => (n.action = { type: 'submit' })), expect: 'reject', mistake: true },
	{ name: 'dispatch name with capitals', doc: mutate(quiz(), 'submit', (n) => (n.action = { type: 'dispatch', name: 'Submit' })), expect: 'reject', mistake: true },
	{ name: 'open action to http', doc: mutate(quiz(), 'submit', (n) => (n.action = { type: 'open', url: 'http://x.test' })), expect: 'reject', mistake: true },
	{ name: 'bind to a $ path', doc: mutate(settings(), 'name', (n) => (n.bind = '$account.address')), expect: 'reject', mistake: true },
	{ name: 'bad expression operator', doc: mutate(lesson(), 'prog', (n) => (n.value = { bind: 'progress', times: 100 })), expect: 'reject', mistake: true },
	{ name: 'children on a button', doc: mutate(quiz(), 'submit', (n) => (n.children = [{ id: 'x', type: 'text', text: 'x' }])), expect: 'reject', mistake: true },
	{ name: 'visible "false" (strict)', doc: mutate(quiz(), 'h', (n) => (n.visible = 'false')), expect: 'reject', mistake: true },
	{ name: 'inputType "pasword" (strict)', doc: mutate(settings(), 'name', (n) => (n.inputType = 'pasword')), expect: 'reject', mistake: true },
	{ name: 'widget unknown prop (strict component)', doc: { version: 1, id: 'w', revision: 1, root: { id: 'w', type: 'widget', html: '<p>x</p>', sandbox: 'allow-scripts' } }, expect: 'reject', mistake: true },
	{ name: 'widget external as a string', doc: { version: 1, id: 'w', revision: 1, root: { id: 'w', type: 'widget', html: '<p>x</p>', external: 'https://cdn.example.com' } }, expect: 'reject', mistake: true },
	// Patches.
	{ name: 'patch: setState + setProps', doc: quiz(), patch: { type: 'patch', document: 'quiz', baseRevision: 1, operations: [{ op: 'setState', path: 'done', value: 1 }, { op: 'setProps', id: 'h', props: { text: 'Question 2' } }] }, expect: 'clean' },
	{ name: 'patch: setProps unknown prop', doc: quiz(), patch: { type: 'patch', document: 'quiz', baseRevision: 1, operations: [{ op: 'setProps', id: 'h', props: { text: 'Next', colour: 'red' } }] }, expect: 'warn', mistake: true },
	{ name: 'patch: insert node with a bad icon', doc: quiz(), patch: { type: 'patch', document: 'quiz', baseRevision: 1, operations: [{ op: 'insert', parent: 'root', node: { id: 'ok', type: 'badge', text: 'Done', icon: 'sparkle' } }] }, expect: 'warn', mistake: true },
	{ name: 'patch: stale baseRevision', doc: quiz(), patch: { type: 'patch', document: 'quiz', baseRevision: 3, operations: [{ op: 'setState', path: 'done', value: 1 }] }, expect: 'reject', mistake: true },
	{ name: 'patch: unknown node id', doc: quiz(), patch: { type: 'patch', document: 'quiz', baseRevision: 1, operations: [{ op: 'remove', id: 'nope' }] }, expect: 'reject', mistake: true },
];
