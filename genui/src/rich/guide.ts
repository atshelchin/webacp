// The `rich` guide topic: what the agent can write in a message.
import { getComponent } from '../core/registry.ts';

const F = '```';

export const CHART_EXAMPLE = '{"kind":"bar","title":"Revenue","categories":["2022","2023","2024"],"series":[{"name":"Revenue","data":[12,18,25]}],"y":{"unit":"M$"}}';
export const GRAPH_EXAMPLE = '{"functions":[{"fn":"a*x^2+b","label":"y = ax² + b"}],"params":[{"name":"a","min":-3,"max":3,"value":1},{"name":"b","min":-5,"max":5,"value":0}],"x":[-5,5],"y":[-5,10]}';
export const GENUI_EXAMPLE =
	'{"type":"card","title":"Phrase of the day","children":[{"id":"de","type":"text","size":"lg","text":"Ich lerne jeden Tag."},{"id":"acts","type":"row","children":[{"id":"say","type":"button","text":"Listen","icon":"volume-2","variant":"secondary","action":{"type":"speak","text":"Ich lerne jeden Tag.","lang":"de-DE"}},{"id":"copy","type":"button","text":"Copy","icon":"copy","variant":"ghost","action":{"type":"copy","text":"Ich lerne jeden Tag."}}]}]}';

export function RICH_GUIDE(): string {
	const graph = getComponent('graph');
	return `RICH TEXT IN YOUR MESSAGES
Your reply is rendered as Markdown (CommonMark + GitHub tables, strikethrough, task lists). Raw HTML is shown as text: never write HTML.
- # to #### headings, **bold**, *italic*, ~~strike~~, \`code\`, > quotes, lists, --- rules.
- Tables: | a | b | with a |---|---| row under the header (:---: centers, ---: right-aligns).
- Task lists: "- [ ] to do" / "- [x] done" (read-only checkboxes).
- Links: [text](https://…). Only https links are clickable; bare https URLs are linked automatically.
- Files on the person's computer: [app.ts:12](src/app.ts:12), [notes](/Users/ada/notes.md), C:\\path or file:///…: the page opens them on the device. Relative paths are relative to your working directory.
- Images: ![what it shows](https://…/x.png) (https, or data:image/png|jpeg|gif|webp;base64).
- Math (KaTeX): inline $E = mc^2$ or \\(…\\); display $$\\int_0^1 x^2\\,dx$$ or \\[…\\], best on its own lines; "$$…$$ (1)" numbers it. A $ directly followed by a non-space starts math: write \\$5 for money.
- Code: ${F}ts fences (ts, js, py, rust, go, sql, bash, json, yaml, toml, html, css, diff, c, cpp, java, kotlin, swift, php, ruby, dockerfile, graphql…) are highlighted, with a Copy button.

RICH BLOCKS: a fence with one of these languages is drawn where it stands. Its body must be valid; while you are still writing it the person sees a calm placeholder, and a block that cannot be read says so.
${F}mermaid: flowchart, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, gantt, timeline, mindmap, pie, journey… drawn in the app's colors (do not add styles or themes); the person can open it larger.
${F}mermaid
flowchart LR
  Q[Question] --> C{Cached?}
  C -->|yes| A[Answer]
  C -->|no| F[Fetch] --> A
${F}
${F}chart: the JSON is the props of a "chart" node (see "chart" in the component reference; topic "figures" for advice):
${F}chart
${CHART_EXAMPLE}
${F}
${graph ? `${F}graph: the props of a "graph" node: functions of x, implicit curves, points, sliders:\n${F}graph\n${GRAPH_EXAMPLE}\n${F}\n` : ''}${F}genui: one GenUI node (or a whole document) rendered inline with the protocol above, for static or locally interactive cards: state, speak, copy, open (reading aloud, copying, showing/hiding, switching, counting and scoring are always local actions, never dispatch). It cannot be patched, so for anything you must answer use ui_render (a "dispatch" here still reaches you, and only a new message can answer it). Node ids are optional at the top level.
${F}genui
${GENUI_EXAMPLE}
${F}

WHAT TO USE WHEN
- Explain in the message itself: short sections, plain sentences, formulas, small tables, code. That reads best.
- Put a chart or diagram right where it helps: the sentence that introduces it before, what to notice after. Prefer them to building UI for a picture.
- A genui block is for a small card that belongs to this message and needs no answer from you (a phrase to listen to, a checklist, a tiny calculator). It cannot be patched later.
- Use ui_render for the app's working surface: anything the person returns to, that you answer by patching it (ui_patch) or read with ui_get (lessons, forms, dashboards).`;
}
