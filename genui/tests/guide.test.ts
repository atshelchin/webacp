// The agent-facing guide stays small and sufficient, and the lenient validation turns
// slips into warnings without letting anything unsafe through. A deterministic proxy for
// an agent's first-try success (see tests/corpus.ts); budgets are tests.
import { describe, expect, test } from 'bun:test';
import '../src/chat/index.ts';
import { chatInstructions, coreInstructions, firstPromptGuide, MAX_INSTRUCTIONS } from '../src/chat/instructions.ts';
import { formatEvent } from '../src/chat/format.ts';
import { buildModel, patchModel } from '../src/core/document.ts';
import { getGuide, guideTopics } from '../src/core/guides.ts';
import { type ComponentSpec, type ValidateOptions, validateDocument, validatePatch } from '../src/core/protocol.ts';
import { componentTypes, describeComponentsCompact, everydayTypes, getComponent } from '../src/core/registry.ts';
import { runtimeGuide } from '../src/core/runtime.ts';
import { CORPUS, type CorpusItem, type Expect } from './corpus.ts';

const lookup = (t: string): ComponentSpec | undefined => getComponent(t);
const read = (f: string) => Bun.file(`${import.meta.dir}/../examples/${f}/instructions.md`).text();

/** What the page does with a corpus item: strict = before this change, lenient = now. */
function outcome(item: CorpusItem, lenient: boolean): { result: Expect; messages: string[] } {
	const opts: ValidateOptions = { lookup, ...(lenient ? { warnings: [] } : {}) };
	const d = validateDocument(item.doc, opts);
	if (!d.ok) return { result: 'reject', messages: d.errors };
	if (item.patch) {
		const p = validatePatch(item.patch);
		if (!p.ok) return { result: 'reject', messages: p.errors };
		const popts: ValidateOptions = { lookup, ...(lenient ? { warnings: [] } : {}) };
		const r = patchModel(buildModel(d.value), (d.value.state ?? {}) as never, p.value, popts);
		if (!r.ok) return { result: 'reject', messages: r.errors };
		return { result: popts.warnings?.length ? 'warn' : 'clean', messages: popts.warnings ?? [] };
	}
	return { result: opts.warnings?.length ? 'warn' : 'clean', messages: opts.warnings ?? [] };
}

describe('the corpus (proxy for first-try validity)', () => {
	test('every item does what it should under the lenient page', () => {
		const wrong = CORPUS.map((item) => ({ item, got: outcome(item, true) })).filter(({ item, got }) => got.result !== item.expect);
		expect(wrong.map(({ item, got }) => `${item.name}: expected ${item.expect}, got ${got.result}: ${got.messages.join(' | ')}`)).toEqual([]);
	});

	test('reject rate before and after; nothing rejected before is clean now', () => {
		const before = CORPUS.filter((i) => outcome(i, false).result === 'reject').length;
		const after = CORPUS.filter((i) => outcome(i, true).result === 'reject').length;
		for (const i of CORPUS) if (outcome(i, false).result !== 'reject') expect(outcome(i, true).result).toBe('clean');
		console.log(`corpus: ${CORPUS.length} items (${CORPUS.filter((i) => i.mistake).length} with a typical mistake); rejected before ${before}, after ${after}`);
		expect(after).toBeLessThan(before);
	});

	test('leniency only removes: what it applies passes the strict validation, and the input is untouched', () => {
		for (const item of CORPUS.filter((i) => !i.patch)) {
			const before = JSON.stringify(item.doc);
			const r = validateDocument(item.doc, { lookup, warnings: [] });
			expect(JSON.stringify(item.doc)).toBe(before);
			if (!r.ok) continue;
			const strict = validateDocument(r.value, { lookup });
			expect(strict.ok ? [] : strict.errors).toEqual([]);
		}
	});

	test('warnings name the node and suggest the nearest valid value', () => {
		const gradcap = outcome(CORPUS.find((i) => i.name === 'badge icon "gradcap"')!, true);
		expect(gradcap.messages).toEqual(['"lvl" (badge): ignored "icon": "gradcap" is not a valid icon name — nearest: "graduation-cap"; ui_guide topic "icons" lists all']);
		const variant = outcome(CORPUS.find((i) => i.name === 'button variant "outline"')!, true);
		expect(variant.messages[0]).toContain('"t1-hint" (button): ignored "variant": "outline" must be one of "primary", "secondary", "ghost", "danger"');
		const color = outcome(CORPUS.find((i) => i.name === 'unknown prop "color" on button')!, true);
		expect(color.messages).toEqual(['"t1-check" (button): ignored unknown prop "color"']);
		const level = outcome(CORPUS.find((i) => i.name === 'heading level 5')!, true);
		expect(level.messages).toEqual(['"title" (heading): "level" 5 is out of range 1..4; used 4']);
		// Errors stay errors, but short: the nearest names, not 155 icons.
		const node = outcome(CORPUS.find((i) => i.name === 'icon node name "gradcap" (required)')!, true);
		expect(node.messages.join('').length).toBeLessThan(250);
		expect(node.messages[0]).toContain('nearest: "graduation-cap"');
		const lable = outcome(CORPUS.find((i) => i.name === 'misspelt required "lable"')!, true);
		expect(lable.messages).toContain('root.children[0] (id "general"): missing required prop "label" (got "lable")');
	});
});

describe('guide sufficiency: the compact overview has what documents use', () => {
	const compact = describeComponentsCompact();
	const lineOf = (type: string) => compact.split('\n').find((l) => l.startsWith(`${type}+ `) || l.startsWith(`${type} `) || l.startsWith(`${type}:`) || l.startsWith(`${type}+:`));

	// Prop use per component over the valid corpus documents.
	const uses = new Map<string, { n: number; props: Map<string, number> }>();
	for (const item of CORPUS.filter((i) => i.expect === 'clean')) {
		const walk = (n: Record<string, unknown>) => {
			const u = uses.get(n.type as string) ?? { n: 0, props: new Map() };
			uses.set(n.type as string, u);
			u.n++;
			for (const k of Object.keys(n)) if (k !== 'id' && k !== 'type' && k !== 'children' && k !== 'visible') u.props.set(k, (u.props.get(k) ?? 0) + 1);
			((n.children as Record<string, unknown>[] | undefined) ?? []).forEach(walk);
		};
		walk(item.doc.root as Record<string, unknown>);
	}

	test('every everyday component has a line with its required props and the props ≥ 20 % of its uses take', () => {
		const missing: string[] = [];
		for (const type of everydayTypes()) {
			const line = lineOf(type);
			const spec = getComponent(type)!;
			if (!line) {
				missing.push(`${type}: no line`);
				continue;
			}
			const u = uses.get(type);
			const common = u ? [...u.props].filter(([, k]) => k / u.n >= 0.2).map(([p]) => p) : [];
			const needed = new Set([...Object.entries(spec.props).filter(([, p]) => p.required).map(([k]) => k), ...common.filter((p) => Object.hasOwn(spec.props, p))]);
			for (const prop of needed) {
				if (!new RegExp(`(?:^|[\\s:])${prop}[*?:\\s]|(?:^|[\\s:])${prop}$`).test(line)) missing.push(`${type}.${prop}`);
				const ps = spec.props[prop]!;
				if (ps.kind === 'enum' && ps.values!.length <= 12) for (const v of ps.values!) if (!line.includes(v)) missing.push(`${type}.${prop} value ${v}`);
			}
		}
		expect(missing).toEqual([]);
	});

	test('every other component is named, and every component is reachable in full through ui_guide', async () => {
		for (const type of componentTypes()) {
			expect(compact).toMatch(new RegExp(`(?:^|[\\s;(])${type}[+ :(;.]`, 'm'));
			const full = (await getGuide(`component:${type}`))!;
			expect(full.startsWith(`${type} — `)).toBe(true);
			for (const prop of Object.keys(getComponent(type)!.props)) expect(full).toContain(`  ${prop}: `);
		}
		expect(await getGuide('component:nope')).toContain('No component "nope"');
		expect(await getGuide('components')).toContain('lumencode — ');
		expect(guideTopics().slice(0, 1)).toEqual([{ topic: 'component:<type>', title: 'One component with all its props, e.g. component:chart' }]);
	});
});

describe('budgets', () => {
	const fixed = () => firstPromptGuide(runtimeGuide(), guideTopics());

	test('the first prompt\'s fixed part (protocol + overview + topics, no app text) ≤ 6000 characters', () => {
		expect(fixed().length).toBeLessThanOrEqual(6000);
		// It was 17 045 before the overview replaced the full reference.
		expect(fixed()).not.toContain('Single-line text field');
	});

	test('the registered instructions stay within 8000 with each example\'s domain text', async () => {
		expect(coreInstructions().length).toBeLessThanOrEqual(3200);
		for (const app of ['language', 'marketing', 'memory']) {
			const domain = await read(app);
			expect(domain.length).toBeLessThanOrEqual(3000);
			expect(Array.from(chatInstructions(domain)).length).toBeLessThan(MAX_INSTRUCTIONS);
			expect(domain).toContain('"capability":"chat.new"');
		}
	});

	test('an event carries its envelope plus only what changed: under 400 characters for one answer', () => {
		const state = { answers: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`q${i}`, 'an answer of some length'])), step: 3 };
		const full = formatEvent({ type: 'event', name: 'check_task', document: 'lesson', revision: 4, label: 'Checked task 3', payload: { task: 3 }, state });
		const delta = formatEvent({ type: 'event', name: 'check_task', document: 'lesson', revision: 4, label: 'Checked task 3', payload: { task: 3 }, state, delta: { changed: { 'answers.q3': 'It is exciting' } } });
		expect(delta.length).toBeLessThan(400);
		expect(full.length).toBeGreaterThan(delta.length * 2);
	});
});
