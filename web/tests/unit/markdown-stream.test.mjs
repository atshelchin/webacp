// A reply drawn as it streams in (block by block, keeping what the new text cannot
// change) must be the reply drawn at once, at every step; and a text that may have no
// math must render the same before KaTeX is loaded as after.
import { test } from "node:test";
import assert from "node:assert/strict";
import katex from "katex";
import texmath from "markdown-it-texmath";
import {
  renderBlocks,
  renderMarkdown,
  useMath,
  waitsForMath,
} from "../../src/lib/demo/render/markdown.ts";

const docs = [
  "# Plan\n\nThe relay forwards **ciphertext** only; see `src/lib/demo/chat/chat.svelte.ts:12`.\n\n- one\n- two\n  - nested\n- three\n\n1. first\n2. second\n\n3. loose third\n\nAfter the list.\n",
  "```ts\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n\n\nconst x = 1;\n```\n\nText after.\n\n~~~\ntilde fence\n~~~\n\n````md\n```inner```\n````\n\n```\nnot closed\n\nstill code",
  "Energy is $E = mc^2$ and $$\\int_0^1 x^2\\,dx = \\tfrac13$$ inline.\n\n$$\nf(x) = a\n- b\n+ c\n$$\n\nThen \\(a+b\\) and\n\n\\[\nx\n\n- y\n\\]\n\n$$x$$ (1)\n\nCosts $5 to $10, and echo $$ in a shell.\n",
  "| a | b |\n|---|:-:|\n| 1 | $2$ |\n| 3 | `x` |\n\nAfter the table.\n\n> quote line\nlazy continuation\n> more\n\nSetext\n===\n\nAnother\n---\n\n***\n\n    indented code\n\n    more code\nend\n",
  "A [link](https://example.com/x) and [file](/Users/me/a.pdf:3), [rel](files/合成.html), [win](file:///C:/a/b.txt), <https://auto.link>, www.example.com, mail@example.com, [mailto](mailto:a@b.c), [http](http://localhost:5173).\n\n<div>raw html is text</div>\n\n*em* _em_ **strong** ~~strike~~\n",
  "Uses [the spec][spec] before it is defined.\n\nMore text.\n\n[spec]: https://example.com/spec\n\nAnd [spec] again.\n",
  "```mermaid\ngraph TD\n  A-->B\n```\n\n```graph\n{\"nodes\": [{\"id\": \"a\"}], \"edges\": []}\n```\n\n```chart\n{\"type\": \"bar\", \"data\": [1, 2, 3]}\n```\n\n{{fig-1}}\n\nDone.\n",
  "Line one\r\nline two\r\n\r\n- a\r\n- b\r\n\r\nend\r\n",
  "```sh\necho $$\n```\n\n$$\na\n\n- b\n$$\n\nThen $x$ and a$$][$ and $$y$$ inline, \\$z$ escaped.\n\n> $$\n> q\n> $$\n",
  "- item\n\n  continued in the item\n\n      code in the item\n\n- next\n\n> - quoted list\n>\n>   more\n\n1) paren list\n2) two\n",
];

let seed = 7;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function chunks(text, average) {
  const out = [];
  for (let i = 0; i < text.length; ) {
    const n = Math.max(1, Math.round(average * (0.5 + random())));
    out.push(text.slice(i, i + n));
    i += n;
  }
  return out;
}
const html = (rendered) => rendered.blocks.map((b) => b.html).join("");

function stream(doc, average) {
  let text = "";
  let rendered;
  for (const piece of chunks(doc, average)) {
    text += piece;
    rendered = renderBlocks(text, rendered);
    assert.equal(html(rendered), renderMarkdown(text), `${JSON.stringify(text)} (chunks of ~${average})`);
  }
}

function streamsLikeAtOnce() {
  for (const doc of docs) for (const average of [1, 3, 12, 60]) stream(doc, average);
  // And the fuzz below, a character at a time and joined in fours.
  for (const doc of fuzz.slice(0, 600)) stream(doc.repeat(4), 1);
}

test("streamed block by block is drawn at once, at every step", streamsLikeAtOnce);

test("the blocks before the changed tail are kept, not rendered again", () => {
  const first = renderBlocks("# A\n\npara one\n\npara two\n\npara thr");
  const next = renderBlocks("# A\n\npara one\n\npara two\n\npara three\n", first);
  assert.equal(next.blocks[0], first.blocks[0]);
  assert.equal(next.blocks[1], first.blocks[1]);
  assert.notEqual(next.blocks[3], first.blocks[3]);
});

// Fuzz: strings made of what math and Markdown are made of.
const pieces = ["$", "$$", "\\", "(", ")", "[", "]", "x", "1", " ", "\n", "\n\n", "- ", "> ", "`", "```\n", "| a |", "*", "\\(", "\\)", "\\[", "\\]", "E = mc^2", "#", "a$", "$b", "5"];
const fuzz = [];
for (let i = 0; i < 20000; i++) {
  let s = "";
  const n = 1 + Math.floor(random() * 24);
  for (let k = 0; k < n; k++) s += pieces[Math.floor(random() * pieces.length)];
  fuzz.push(s);
}
const formula = "A $\\text{Costs \\$1}$";
const samples = [...docs, ...fuzz, "costs $5", "from $5 to $10", "a $ b", "echo $HOME", "echo $$", "$5 and 6$", "a$$][$", formula];
// Before KaTeX: what each renders to, and whether it would wait for KaTeX.
const plain = new Map(samples.map((s) => [s, { html: renderMarkdown(s), waits: waitsForMath(s) }]));

test("a text that does not wait for KaTeX renders the same with it", () => {
  useMath({ katex, texmath });
  let checked = 0;
  for (const s of samples) {
    const before = plain.get(s);
    if (before.waits) continue;
    checked++;
    assert.equal(renderMarkdown(s), before.html, JSON.stringify(s));
  }
  assert.ok(checked > 1000, `${checked} checked`);
  assert.equal(plain.get("costs $5").waits, false);
  assert.equal(plain.get("a$$][$").waits, true); // math to texmath
  assert.equal(plain.get(formula).waits, true);
  assert.equal(waitsForMath(formula), false);
  assert.match(renderMarkdown(formula), /class="katex"/);
  // KaTeX is used once loaded.
  assert.match(renderMarkdown("$x$"), /class="katex"/);
});

test("with math: streamed block by block is drawn at once, at every step", streamsLikeAtOnce);
