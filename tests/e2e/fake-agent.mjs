// A stand-in ACP agent for tests: it spends nothing, notes what it is told
// (FAKE_AGENT_LOG, one JSON line each), and in the upkeep run asks to change
// files, so the device's answers can be checked.
import fs from "node:fs";
import readline from "node:readline";

const log = (entry) => fs.appendFileSync(process.env.FAKE_AGENT_LOG, `${JSON.stringify(entry)}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const waiting = new Map();
const cancelled = new Set();
let nextId = 1000;

function ask(sessionId, path) {
  return new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    const options = [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Reject" }];
    send({ id, method: "session/request_permission", params: { sessionId, options, toolCall: { toolCallId: `t${id}`, title: path, kind: "edit", locations: [{ path }] } } });
  });
}

// "ECHO<<…>>ECHO" in a prompt: that is the answer (a test's way to have the page draw something); otherwise "done".
const echo = (text) => /ECHO<<([\s\S]*?)>>ECHO/.exec(text)?.[1] ?? "done";

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const m = JSON.parse(line);
  if (!m.method) return waiting.get(m.id)?.(m.result?.outcome);
  // A turn stopped (`session/cancel`): noted; a reply being written ends with `cancelled`.
  if (m.method === "session/cancel") return log({ cancel: m.params.sessionId }), cancelled.add(m.params.sessionId);
  if (m.method === "initialize") return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (m.method === "session/new") return send({ id: m.id, result: { sessionId: `fake-${process.pid}-${nextId++}` } });
  if (m.method === "session/prompt") {
    const { sessionId } = m.params;
    const text = m.params.prompt.map((block) => block.text ?? "").join("\n");
    const upkeep = text.startsWith("You go over");
    log({ upkeep, text });
    if (upkeep) {
      for (const file of ["memory/person.md", "lists/books.md", "lists/README.md", "goals/read.md", "data/app.db"]) {
        const outcome = await ask(sessionId, file);
        log({ file, allowed: outcome?.optionId === "yes" });
      }
    }
    // FAKE_AGENT_REPLY: answer with this, written a few characters at a time (FAKE_AGENT_CHUNK_MS apart), as a
    // real agent streams; the times of its first and last piece go to the log.
    const reply = !upkeep && process.env.FAKE_AGENT_REPLY;
    if (reply) {
      const every = Number(process.env.FAKE_AGENT_CHUNK_MS ?? 60);
      const chars = [...reply];
      log({ replyStarted: Date.now() });
      cancelled.delete(sessionId);
      for (let i = 0; i < chars.length; i += 4) {
        if (cancelled.delete(sessionId)) return send({ id: m.id, result: { stopReason: "cancelled" } });
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: chars.slice(i, i + 4).join("") } } } });
        await new Promise((r) => setTimeout(r, every));
      }
      log({ replyEnded: Date.now() });
      return send({ id: m.id, result: { stopReason: "end_turn" } });
    }
    send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: echo(text) } } } });
    return send({ id: m.id, result: { stopReason: "end_turn" } });
  }
  if (m.id !== undefined) send({ id: m.id, result: {} });
});
