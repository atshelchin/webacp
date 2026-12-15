// What GenUI itself puts into an agent's context, before and after the compact guide,
// warnings and state deltas: `bun tests/context-budget.ts`. Characters, not tokens.
//
// (a) replays the STRUCTURE of a recorded 10-minute lesson (one first prompt, a question
// form, a ~8.6 KB lesson render, a ~9.7 KB render rejected for one unknown icon name, the
// icons topic read, the same render again, four patches, two UI events) with synthetic
// documents of the same size; (b) three scripted scenarios. "Before" uses the formats
// this page sent until now (whole guide, whole state per event, the rejection listing all
// icon names); "after" uses the current code. The agent's own actions are the same in both
// except where the change removes them (the resend after a rejection).
import '../src/chat/index.ts';
import { EVENT_NOTE, LEGACY_EVENT_NOTES, formatEvent } from '../src/chat/format.ts';
import { firstPromptGuide } from '../src/chat/instructions.ts';
import { stateDelta } from '../src/core/delta.ts';
import { guideTopics, getGuide } from '../src/core/guides.ts';
import { ICON_NAMES } from '../src/icons/icons.ts';
import type { JsonObject, UIEvent } from '../src/core/protocol.ts';
import { runtimeGuide } from '../src/core/runtime.ts';
import { dashboard, lesson, quiz } from './corpus.ts';

/** The first prompt's guide block without the app's text, measured on the code before this change. */
const BEFORE_FIXED = 17_045;
const domain = await Bun.file(`${import.meta.dir}/../examples/language/instructions.md`).text();
const afterFixed = firstPromptGuide(runtimeGuide(), guideTopics()).length;

const size = (v: unknown) => JSON.stringify(v).length;
const event = (doc: JsonObject, name: string, before: JsonObject, after: JsonObject, payload: JsonObject = {}): { old: number; now: number } => {
	const base: UIEvent = { type: 'event', name, document: doc.id as string, revision: 2, label: `Did ${name}`, payload, state: after };
	return { old: formatEvent(base).replace(EVENT_NOTE, LEGACY_EVENT_NOTES[0]!).length, now: formatEvent({ ...base, delta: stateDelta(before, after) }).length };
};
const result = (doc: string, rev: number) => size({ document: doc, ok: true, revision: rev });

interface Row {
	name: string;
	firstOld: number;
	firstNow: number;
	renders: number;
	renderOld: number;
	renderNow: number;
	eventsN: number;
	eventsOld: number;
	eventsNow: number;
	resultsOld: number;
	resultsNow: number;
}
const rows: Row[] = [];

// ---- (a) the recorded lesson's structure ---------------------------------------------------------
{
	const a = lesson('book-open', 9); // ≈ the first lesson render (8.6 KB)
	const b = lesson('book-open', 10); // ≈ the 9.7 KB one
	const bad = lesson('gradcap', 10);
	const rejection = `Not applied; the interface is unchanged. Fix these and send again:\n- root.children[0].children[1] (id "lvl"): prop "icon": must be one of ${ICON_NAMES.map((n) => JSON.stringify(n)).join(', ')}`;
	const warned = `Applied: document "lesson" is at revision 1.\nApplied without these (patch them only if they matter):\n- "lvl" (badge): ignored "icon": "gradcap" is not a valid icon name — nearest: "graduation-cap"; ui_guide topic "icons" lists all`;
	const st = b.state as JsonObject;
	const e1 = event(b, 'check_task', st, { ...st, a1: 'It is exciting' });
	const e2 = event(b, 'check_task', { ...st, a1: 'It is exciting', step: 2 }, { ...st, a1: 'It is exciting', step: 2, a2: 'I binge-watched the whole season because I was hooked.' });
	const patches = [459, 143, 778]; // agent-written; the same before and after
	rows.push({
		name: '(a) recorded lesson, synthetic',
		firstOld: BEFORE_FIXED + domain.length,
		firstNow: afterFixed + domain.length,
		renders: 3,
		renderOld: size(a) + size(bad) + size(b),
		renderNow: size(a) + size(bad), // applied with a warning: no resend
		eventsN: 2,
		eventsOld: e1.old + e2.old,
		eventsNow: e1.now + e2.now,
		// ask answer + render results + icons topic + patch results
		resultsOld: 300 + result('lesson', 1) + rejection.length + (await getGuide('icons'))!.length + result('lesson', 1) + patches.length * result('lesson', 2),
		resultsNow: 300 + result('lesson', 1) + warned.length + patches.length * result('lesson', 2),
	});
}

// ---- (b) scenarios -------------------------------------------------------------------------------
function scenario(name: string, doc: JsonObject, steps: { change: (s: JsonObject, i: number) => JsonObject; patch: (s: JsonObject, i: number) => JsonObject }[]) {
	let state = doc.state as JsonObject;
	let old = 0;
	let now = 0;
	let results = 0;
	for (const [i, step] of steps.entries()) {
		const after = step.change(state, i);
		const e = event(doc, 'step', state, after, { i });
		old += e.old;
		now += e.now;
		state = step.patch(after, i); // the agent's patch (setState feedback…), known to it
		results += result(doc.id as string, i + 2);
	}
	rows.push({ name, firstOld: BEFORE_FIXED + domain.length, firstNow: afterFixed + domain.length, renders: 1, renderOld: size(doc), renderNow: size(doc), eventsN: steps.length, eventsOld: old, eventsNow: now, resultsOld: results + result(doc.id as string, 1), resultsNow: results + result(doc.id as string, 1) });
}

const q = quiz(5);
scenario(
	'(b1) quiz, 5 questions',
	q,
	Array.from({ length: 5 }, () => ({
		change: (s, i) => ({ ...s, answers: { ...(s.answers as JsonObject), [`q${i}`]: 'b' } }),
		patch: (s, i) => ({ ...s, done: i + 1, [`fb${i}`]: 'Right: the second one.' }),
	})),
);
const d = dashboard(8);
scenario(
	'(b2) form + table dashboard, 4 filters',
	d,
	Array.from({ length: 4 }, () => ({
		change: (s, i) => ({ ...s, f: { ...(s.f as JsonObject), region: ['EU', 'US', 'APAC', 'EU'][i]! } }),
		patch: (s, i) => ({ ...s, rows: (s.rows as JsonObject[]).map((r, k) => ({ ...r, total: `$${(k + i + 2) * 41}` })) }),
	})),
);
const t = lesson('book-open', 6);
scenario(
	'(b3) tutoring, 30 turns',
	t,
	Array.from({ length: 30 }, () => ({
		change: (s, i) => ({ ...s, [`a${(i % 6) + 1}`]: `Answer number ${i + 1}, a sentence the learner wrote in English.` }),
		patch: (s, i) => ({ ...s, step: (i % 6) + 2, progress: (i + 1) / 30, [`fb${(i % 6) + 1}`]: 'Good; one article missing.' }),
	})),
);

const pad = (v: string | number, n: number) => String(v).padStart(n);
console.log(`first prompt, fixed part (no app text): before ${BEFORE_FIXED}, after ${afterFixed}; the language app's instructions add ${domain.length} to both`);
// The page's guide block as sent: without the app's text when a 0.3.13+ computer holds it as the
// rules of the app's folder and the session works there (the device puts it in front, in
// <webacp-context>, with its own folder rules); with it otherwise. The table below is the fallback.
const onDevice = firstPromptGuide(runtimeGuide(), guideTopics(), '').length;
const fallback = firstPromptGuide(runtimeGuide(), guideTopics(), domain).length;
console.log(`page's guide block, language app: app folder on WebACP 0.8.0 ${onDevice}; fallback (older device, setup refused, another folder) ${fallback}\n`);
console.log(`${'scenario'.padEnd(40)} ${pad('1st prompt', 16)} ${pad('renders', 16)} ${pad('events (n)', 22)} ${pad('tool results', 16)} ${pad('page-made total', 18)}`);
for (const r of rows) {
	const totalOld = r.firstOld + r.eventsOld + r.resultsOld;
	const totalNow = r.firstNow + r.eventsNow + r.resultsNow;
	console.log(
		`${r.name.padEnd(40)} ${pad(`${r.firstOld}→${r.firstNow}`, 16)} ${pad(`${r.renderOld}→${r.renderNow}`, 16)} ${pad(`${r.eventsOld}→${r.eventsNow} (${r.eventsN})`, 22)} ${pad(`${r.resultsOld}→${r.resultsNow}`, 16)} ${pad(`${totalOld}→${totalNow}`, 18)}  per event ${Math.round(r.eventsOld / r.eventsN)}→${Math.round(r.eventsNow / r.eventsN)}`,
	);
}
