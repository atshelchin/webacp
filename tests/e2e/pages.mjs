// The protocol-level suites use the independent JavaScript encrypted socket.
// One browser may open several pages: each connection has its own RPC ids.
import { RELAY, newKey, pairDevice, sealedSocket, sign, within } from "./lib.mjs";

export function pages(bin, env, { voice = false } = {}) {
  async function newPage(origin, nextId = 1) {
    const { pair, pub: key } = await newKey();
    const { status: { device, devicePub } } = await pairDevice({ bin, env, key, origin });
    return { pair, key, device, devicePub, origin, nextId };
  }

  async function open(page, receive = () => {}) {
    const { key, pair, origin, device, devicePub } = page;
    const ts = Date.now();
    const sig = await sign(page, `webacp/connect/v1\n${device}\n${ts}`);
    const ws = page.ws = sealedSocket(`${RELAY}/v1/connect?device=${device}&key=${key}&ts=${ts}&sig=${sig}`,
      { headers: { Origin: origin } }, { signingKey: pair.privateKey, device, devicePub });
    const pending = new Map();
    page.strays = [];
    page.heard = [];
    page.waiters = new Set();
    await within(new Promise(online => ws.addEventListener("message", e => {
      const m = JSON.parse(e.data);
      if (m.method === "_webacp/status") {
        if (m.params.device === "online") return online();
        if (!voice) return;
      }
      const reply = m.id !== undefined && !m.method;
      if (reply) {
        const resolve = pending.get(m.id);
        if (resolve) resolve(m);
        else page.strays.push(m);
        if (voice) return;
      }
      const event = voice ? { at: performance.now(), ...m } : m;
      page.heard.push(event);
      receive(event);
      for (const listener of page.waiters) listener(event);
      if (voice && process.env.DEBUG && m.method?.startsWith("_webacp/voice/")) console.log("   ", m.method, JSON.stringify(m.params));
    })), 8000);
    page.send = (method, params = {}) => {
      const id = page.nextId++;
      const response = new Promise(resolve => pending.set(id, resolve));
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      return { id, answer: within(response, voice ? 60000 : 20000).finally(() => pending.delete(id)) };
    };
    page.request = (method, params) => page.send(method, params).answer;
    page.notify = (method, params) => ws.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
    return page;
  }
  return { newPage, open };
}

// A timed-out waiter must not consume a later notification.
export async function nextEvent(page, test, ms = 30000) {
  let listener;
  try {
    return await within(new Promise(resolve => {
      listener = m => {
        if (!test(m)) return;
        page.waiters.delete(listener);
        resolve(m);
      };
      page.waiters.add(listener);
    }), ms);
  } finally {
    page.waiters.delete(listener);
  }
}

export async function hear(page, test, ms) {
  const m = page.heard.find(test) ?? await nextEvent(page, test, ms);
  return m === "timeout" ? null : m;
}

// Task notifications are consumed once, unlike the voice playback history.
export async function takeEvent(page, matches, ms) {
  const claim = m => {
    if (!matches(m)) return false;
    const index = page.heard.indexOf(m);
    if (index < 0) return false;
    page.heard.splice(index, 1);
    return true;
  };
  return page.heard.find(claim) ?? nextEvent(page, claim, ms);
}
