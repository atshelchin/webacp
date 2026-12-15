// An app's data lands in its own folder even when the session works in a
// project folder (the owner's agent once wrote a ledger into the shared
// folder). node --experimental-strip-types tests/e2e/app-data.mjs <webacp> <root> <clients/ts/index.ts> [agent…]
import fs from "node:fs";
import path from "node:path";
import { sleep, within, check, newKey, finish } from "./lib.mjs";
import { agentPages } from "./agent-pages.mjs";

const [bin, root, e2ePath, ...agentsArg] = process.argv.slice(2);
const agents = agentsArg.length ? agentsArg : ["claude"];
const E2E = await import(e2ePath);
const ORIGIN = "https://ledger.example";

const { newHome, up, pairWith, Page } = agentPages(bin, root, E2E, ORIGIN, "ledger");

const listAll = (d) => { const out = []; const walk = (x) => { for (const e of fs.readdirSync(x, { withFileTypes: true })) { const f = path.join(x, e.name); e.isDirectory() ? walk(f) : out.push(f); } }; if (fs.existsSync(d)) walk(d); return out.sort(); };
for (const agent of agents) {
  const A = newHome("a");
  const apps = path.join(A.dir, "apps");
  fs.writeFileSync(path.join(A.dir, "config.toml"), `apps_dir = ${JSON.stringify(apps)}\n[memory]\nenabled = false\n`);
  const project = path.join(root, "project");
  fs.rmSync(project, { recursive: true, force: true });
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, "README.md"), "# a project\n");
  const projectBefore = listAll(root);
  const key = await newKey();
  const pa = await pairWith(A, key);
  const upA = up(A);
  await upA.ready;
  const page = await new Page(key, pa.status.device, { devicePub: pa.status.devicePub, idBase: 100 }).open({ e2e: true });
  console.log(`--- ${agent}`);
  const init = await within(page.request("initialize", { protocolVersion: 1, clientCapabilities: {}, _meta: { webacp: { agent, cwd: project } } }), 300000);
  check(init?.result?.protocolVersion === 1, `${agent} starts`);
  const s = await within(page.request("session/new", { cwd: project, mcpServers: [] }), 120000);
  const sessionId = s?.result?.sessionId;
  check(!!sessionId, "a session in a project folder (not the app's)", JSON.stringify(s?.error ?? ""));
  const t = await within(page.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "帮我记一笔账：今天午饭 ¥35。存好，之后要能查。回答简短。" }] }), 400000);
  check(t?.result?.stopReason === "end_turn", "the turn ends", t?.result?.stopReason ?? JSON.stringify(t?.error));
  console.log("  said:", page.text().replace(/\s+/g, " ").slice(0, 240));
  const dir = path.join(apps, "ledger.example");
  if (process.env.DEBUG_APPDATA) {
    console.log("  tools:", page.updates.filter((u) => u.sessionUpdate === "tool_call").map((u) => (u.title ?? "").slice(0, 90)).join(" | "));
    const skeleton = new Set(["AGENTS.md", "CLAUDE.md", ".webacp/app.json"]);
    console.log("  app folder files:", listAll(dir).map((f) => path.relative(dir, f)).filter((f) => !/README|GUIDE|PROBLEMS|INDEX|person\.md|business\/|^\.webacp\//.test(f)).join(", "));
  }
  const data = listAll(path.join(dir, "data")).map((f) => path.relative(dir, f));
  check(data.some((f) => /\.(db|sqlite3?)$/.test(f)) || data.length > 0, "the record is in the app's data folder", data.join(", "));
  const agentsMd = fs.existsSync(path.join(dir, "AGENTS.md")) ? fs.readFileSync(path.join(dir, "AGENTS.md"), "utf8") : "";
  check(/ledger|expense|账|entries|lunch|午饭/i.test(agentsMd), "and described in its AGENTS.md");
  const added = listAll(root).filter((f) => !projectBefore.includes(f));
  check(added.length === 0, "nothing written into the shared folder", added.join(", "));
  page.close(); upA.kill("SIGINT"); await sleep(500);
  fs.rmSync(A.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
}
finish();
