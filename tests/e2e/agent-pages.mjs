// The session, workspace and app data suites use the TypeScript client's
// handshake, and can also look at frames outside an encrypted session.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RELAY, within, sign, pairDevice, startDevice } from "./lib.mjs";

export function agentPages(bin, root, E2E, defaultOrigin, prefix) {
  function newHome(name) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `webacp-${prefix}-${name}-`));
    return { dir, env: { ...process.env, WEBACP_HOME: dir, RUST_LOG: "webacp=info" } };
  }
  const cli = (home, ...args) => spawnSync(bin, args, { env: home.env, encoding: "utf8", input: "" });
  function up(home) {
    return startDevice(bin, root, home.env);
  }
  // With the pairing check (PROTOCOL §2.2): `webacp pair --yes` answers, the page reveals; the codes both show.
  const pairWith = (home, key, { origin = defaultOrigin, name = "Test App" } = {}) => pairDevice({ bin, env: home.env, key, origin: origin || null, name });

  class Page {
    constructor(key, device, { origin = defaultOrigin, devicePub, idBase = 1 } = {}) {
      Object.assign(this, { key, device, origin, devicePub, nextId: idBase, pending: new Map(), raw: [], updates: [], other: [], chain: Promise.resolve(), session: null });
      this.onTool = null;
    }
    async open({ e2e = true } = {}) {
      const ts = Date.now();
      const sig = await sign(this.key, `webacp/connect/v1\n${this.device}\n${ts}`);
      const opts = this.origin ? { headers: { Origin: this.origin } } : undefined;
      this.ws = new WebSocket(`${RELAY}/v1/connect?device=${this.device}&key=${this.key.pub}&ts=${ts}&sig=${sig}`, opts);
      this.closed = new Promise((r) => {
        this.ws.addEventListener("close", (e) => r({ code: e.code, reason: e.reason }));
        this.ws.addEventListener("message", (e) => { const m = JSON.parse(e.data); if (m.method === "_webacp/closed") r(m.params); });
      });
      let online; this.online = new Promise((r) => (online = r));
      let accepted; const accept = new Promise((r) => (accepted = r));
      this.ws.addEventListener("message", async (e) => {
        const m = JSON.parse(e.data);
        this.raw.push(m.method ?? "(response)");
        if (m.method === "_webacp/status") { if (m.params.device === "online") online(true); return; }
        if (m.method === "_webacp/e2e/accept") { accepted(m.params); return; }
        if (m.method === "_webacp/e2e") {
          let inner;
          try { inner = JSON.parse(await this.session.open(m.params)); } catch (err) { this.other.push({ e2eError: String(err) }); return; }
          return this.dispatch(inner);
        }
        this.dispatch(m);
      });
      await within(this.online, 8000);
      if (e2e) {
        const offer = await E2E.makeOffer(this.key.pair.privateKey, this.device);
        this.ws.send(JSON.stringify({ jsonrpc: "2.0", method: "_webacp/e2e/offer", params: offer.params }));
        const acc = await within(accept, 5000);
        this.session = await E2E.finishOffer(offer, acc, this.device, this.devicePub);
      }
      return this;
    }
    send(obj) {
      const text = JSON.stringify(obj);
      this.chain = this.chain.then(async () => this.ws.send(this.session ? await this.session.seal(text) : text));
      return this.chain;
    }
    sendPlain(obj) { this.ws.send(JSON.stringify(obj)); }
    request(method, params = {}) {
      const id = this.nextId++;
      const p = new Promise((resolve) => this.pending.set(id, resolve));
      this.send({ jsonrpc: "2.0", id, method, params });
      return p;
    }
    dispatch(m) {
      if (m.id !== undefined && !m.method) {
        const resolve = this.pending.get(m.id);
        if (resolve) { this.pending.delete(m.id); resolve(m); } else this.other.push(m);
        return;
      }
      if (m.method === "session/request_permission") {
        const allow = m.params.options.find((o) => o.kind === "allow_once") ?? m.params.options[0];
        this.send({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: allow.optionId } } });
        return;
      }
      if (m.method === "_webacp/tools/call") { this.onTool?.(m); return; }
      if (m.method === "session/update") { this.updates.push(m.params.update); return; }
      this.other.push(m);
    }
    text() { return this.updates.filter((u) => u.sessionUpdate === "agent_message_chunk").map((u) => u.content?.text ?? "").join(""); }
    close() { this.ws.close(); }
  }

  return { newHome, cli, up, pairWith, Page };
}
