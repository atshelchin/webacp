// A stand-in ACP agent for tests: it spends nothing, notes what it is told
// (FAKE_AGENT_LOG, one JSON line each), and in the upkeep run asks to change
// files, so the device's answers can be checked. In a scheduled task's run
// (tasks.mjs) it asks for a command, a file of the folder and the device's own
// corner, and writes the file it is let.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const log = (entry) => fs.appendFileSync(process.env.FAKE_AGENT_LOG, `${JSON.stringify(entry)}\n`);
const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const waiting = new Map();
const folders = new Map();
const cancelled = new Set();
let nextId = 1000;

function ask(sessionId, path, call = { title: path, kind: "edit", locations: [{ path }] }) {
  return new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    // FAKE_AGENT_ASK: the three answers Claude Code gives, long one included.
    const options = process.env.FAKE_AGENT_ASK
      ? [{ optionId: "yes", kind: "allow_once", name: "Yes" }, { optionId: "always", kind: "allow_always", name: "Yes, and don't ask again for ls commands" }, { optionId: "no", kind: "reject_once", name: "No" }]
      : [{ optionId: "yes", kind: "allow_once", name: "Allow" }, { optionId: "no", kind: "reject_once", name: "Reject" }];
    send({ id, method: "session/request_permission", params: { sessionId, options, toolCall: { toolCallId: `t${id}`, ...call } } });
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
  if (m.method === "session/new") {
    const sessionId = `fake-${process.pid}-${nextId++}`;
    folders.set(sessionId, m.params.cwd);
    log({ opened: sessionId, meta: m.params._meta ?? null });
    return send({ id: m.id, result: { sessionId } });
  }
  if (m.method === "session/prompt") {
    const { sessionId } = m.params;
    const text = m.params.prompt.map((block) => block.text ?? "").join("\n");
    const upkeep = text.startsWith("You go over");
    const task = text.includes("<webacp-task>");
    log({ upkeep, task, text });
    if (!task && !upkeep && (text.includes("ASK_DEMO_PERMISSION") || process.env.FAKE_AGENT_ASK)) {
      // FAKE_AGENT_ASK: every prompt asks to run a command (what a call cannot approve by itself).
      const call = process.env.FAKE_AGENT_ASK
        ? { title: "ls -la", kind: "execute", rawInput: { command: "ls -la" } }
        : { title: "Review demo.txt", kind: "read" };
      // FAKE_AGENT_ASK=after: it first says it wants to (read aloud in a call, its echo has "可以" in it).
      if (process.env.FAKE_AGENT_ASK === "after") {
        for (const piece of ["我需要先运行", "一个命令，", "可以吗？"]) {
          send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: piece } } } });
          await new Promise((r) => setTimeout(r, 120));
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      const answer = await ask(sessionId, "demo.txt", call);
      log({ demoPermission: answer?.optionId ?? "cancelled" });
    }
    if (task) {
      const command = "curl https://example.com/cards";
      const ran = await ask(sessionId, "", { title: command, kind: "execute", rawInput: { command } });
      const wrote = await ask(sessionId, "data/today.md");
      if (wrote?.optionId === "yes") fs.writeFileSync(path.join(folders.get(sessionId), "data/today.md"), "12 cards\n");
      const own = await ask(sessionId, ".webacp/tasks.json");
      log({ answers: [ran, wrote, own].map((outcome) => outcome?.optionId ?? "cancelled") });
      // "SLOW" in the task: it takes a while, for a test to look at it while it runs.
      if (text.includes("SLOW")) await new Promise((r) => setTimeout(r, 4000));
      const said = "## 12 cards due; list is in data/today.md\n\nI could not fetch new cards: the network was refused.";
      send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: said } } } });
      return send({ id: m.id, result: { stopReason: "end_turn" } });
    }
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
