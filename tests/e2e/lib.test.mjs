import assert from "node:assert/strict";
import { test } from "node:test";
import { nextEvent, hear, takeEvent } from "./pages.mjs";
import { within } from "./lib.mjs";

test("settled requests release their timeout handles", async (t) => {
  const timer = t.mock.method(globalThis, "setTimeout");
  const clear = t.mock.method(globalThis, "clearTimeout");
  assert.equal(await within(Promise.resolve(3), 200), 3);
  await assert.rejects(within(Promise.reject(new Error("closed")), 200), /closed/);
  assert.equal(await within(new Promise(() => {}), 1), "timeout");
  assert.equal(timer.mock.callCount(), 3);
  const cleared = new Set(clear.mock.calls.map(call => call.arguments[0]));
  for (const { result } of timer.mock.calls.slice(0, 2)) assert.ok(cleared.has(result), "timer still retains its callback");
});

test("a timed-out listener cannot consume a later event, and voice playback keeps its history", async () => {
  const page = { waiters: new Set(), heard: [] };
  const audio = { method: "audio" };
  const matches = m => m === audio;
  assert.equal(await nextEvent(page, matches, 1), "timeout");
  assert.equal(page.waiters.size, 0);
  const pending = hear(page, matches);
  for (const event of [{ method: "status" }, audio]) {
    page.heard.push(event);
    for (const listener of page.waiters) listener(event);
  }
  assert.equal(await pending, audio);
  assert.equal(page.waiters.size, 0);
  assert.equal(await hear(page, matches), audio);
});

test("concurrent task listeners consume different messages and preserve unrelated history", async () => {
  const page = { waiters: new Set(), heard: [] };
  const matches = m => m.method === "task";
  const first = takeEvent(page, matches, 200), second = takeEvent(page, matches, 200);
  for (const event of [{ method: "task", id: 1 }, { method: "other" }, { method: "task", id: 2 }]) {
    page.heard.push(event);
    for (const listener of page.waiters) listener(event);
  }
  assert.deepEqual([(await first).id, (await second).id], [1, 2]);
  assert.deepEqual(page.heard, [{ method: "other" }]);
  assert.equal((await takeEvent(page, () => true)).method, "other");
  assert.equal(page.heard.length, 0);
});
