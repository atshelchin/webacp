// Files an agent names in its message: which become links the page opens on the computer.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  filePathIn,
  renderMarkdown,
  withoutLine,
} from "../../src/lib/demo/render/markdown.ts";

test("inline code that may name a file", () => {
  for (const [code, path] of [
    ["files/door-survey.html", "files/door-survey.html"],
    ["README.md", "README.md"],
    ["src/main.rs:12", "src/main.rs"],
    ["src/main.rs:12:5", "src/main.rs"],
    ["/Users/me/My Files/report.pdf", "/Users/me/My Files/report.pdf"],
    ["~/Applications/合成大西瓜.app", "~/Applications/合成大西瓜.app"],
    ["./build/out.png", "./build/out.png"],
    ["C:\\Users\\me\\a.txt", "C:\\Users\\me\\a.txt"],
    ["files/合成大西瓜.html", "files/合成大西瓜.html"],
    ["migrations/001_create_entries.sql", "migrations/001_create_entries.sql"],
  ])
    assert.equal(filePathIn(code), path, code);
  for (const code of [
    "npm run build",
    "Godot --headless --path . build/x.app",
    "https://webacp.dev/a.html",
    "0.10.2",
    "e.g.",
    "x",
    "a|b.txt",
    "--flag.json",
    "tests/shot.gd|shot.tscn",
    "$HOME/a.txt",
  ])
    assert.equal(filePathIn(code), null, code);
});

test("line numbers after a path", () => {
  assert.equal(withoutLine("a.md#L3-L9"), "a.md");
  assert.equal(withoutLine("/a/b.rs:40"), "/a/b.rs");
  assert.equal(withoutLine("C:\\a\\b.rs"), "C:\\a\\b.rs");
  assert.equal(withoutLine("C:\\a\\b.rs:7"), "C:\\a\\b.rs");
});

test("links to files open on the computer; web links open a tab", () => {
  const html = renderMarkdown(
    "[a](/Users/me/a.pdf:3) [b](files/合成.html) [c](file:///tmp/c%20d.png) [w](file:///C:/Users/me/w.txt) [d](https://example.com/x.html) [e](#top) `files/x.py` `npm test`",
  );
  assert.match(html, /data-webacp-file="\/Users\/me\/a\.pdf"/);
  assert.match(html, /data-webacp-file="files\/合成\.html"/);
  assert.match(html, /data-webacp-file="\/tmp\/c d\.png"/);
  assert.match(html, /data-webacp-file="C:\/Users\/me\/w\.txt"/);
  assert.match(html, /href="https:\/\/example\.com\/x\.html" target="_blank"/);
  assert.doesNotMatch(html, /href="#top"[^>]*data-webacp-file/);
  assert.match(
    html,
    /<code data-webacp-maybe="files\/x\.py">files\/x\.py<\/code>/,
  );
  assert.match(html, /<code>npm test<\/code>/);
});
