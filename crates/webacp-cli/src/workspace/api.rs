//! Zero-NPM-dependency Bun TypeScript App API runtime (`~/webacp-apps/<app>/api/`).
//!
//! Each app may hold pure Bun TypeScript endpoints inside `api/*.ts` (never
//! writable by remote web pages over `_webacp/workspace/write`, only by local
//! agents or the user). When a page sends `_webacp/api`, the device wakes a
//! lightweight `bun --no-install` worker scoped to that app's folder (hot-reloading
//! edited scripts by `mtime`, pooling `bun:sqlite` WAL handles under `data/`, and
//! hibernating automatically after 60s of idle time).

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

use crate::agents::shell_env::ShellEnv;

const REQUEST_TIMEOUT: Duration = Duration::from_secs(15);
const IDLE_HIBERNATE: Duration = Duration::from_secs(60);
const REAP_INTERVAL: Duration = Duration::from_secs(15);
const MAX_REQUEST_BYTES: usize = 2 * 1024 * 1024;
const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_ROUTES: usize = 64;
const MAX_ROUTE_DEPTH: usize = 4;

const RUNNER_JS: &str = r###"
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { pathToFileURL } from "node:url";
import { Database } from "bun:sqlite";

const writeOut = process.stdout.write.bind(process.stdout);
// Keep stdout clean for framing: redirect handler logs to stderr.
const logErr = (...args) => console.error(...args);
console.log = logErr;
console.info = logErr;
console.debug = logErr;
console.warn = logErr;

const workspaceRaw = process.env.WEBACP_API_WORKSPACE || process.cwd();
const appName = process.env.WEBACP_API_APP_NAME || "";
const appOrigin = process.env.WEBACP_API_APP_ORIGIN || "";
const workspace = fs.realpathSync(workspaceRaw);
const apiRoot = path.join(workspace, "api");
const dataDir = path.join(workspace, "data");
const filesDir = path.join(workspace, "files");

const dbs = new Map();
const modules = new Map();

function openDb(rawName = "app.sqlite") {
  const name = String(rawName || "app.sqlite").trim();
  if (!name || name.length > 160 || name.includes("\\") || name.includes("\0") || path.isAbsolute(name)) {
    throw Object.assign(new Error("Invalid database name"), { status: 400 });
  }
  const parts = name.split("/").filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || p.startsWith("."))) {
    throw Object.assign(new Error("Database path must stay inside data/"), { status: 400 });
  }
  const rel = parts.join(path.sep);
  if (dbs.has(rel)) return dbs.get(rel);
  fs.mkdirSync(dataDir, { recursive: true });
  const realData = fs.realpathSync(dataDir);
  const target = path.resolve(realData, rel);
  if (target !== realData && !target.startsWith(realData + path.sep)) {
    throw Object.assign(new Error("Database path escaped data/"), { status: 400 });
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const db = new Database(target, { create: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");
  db.run("PRAGMA foreign_keys = ON");
  dbs.set(rel, db);
  return db;
}

function closeAllDbs() {
  for (const db of dbs.values()) {
    try { db.close(false); } catch {}
  }
  dbs.clear();
}

function resolveRoute(reqPath) {
  if (!fs.existsSync(apiRoot)) return null;
  let realApi;
  try {
    realApi = fs.realpathSync(apiRoot);
  } catch {
    return null;
  }
  const cleaned = String(reqPath || "/").split("?")[0].split("#")[0];
  if (cleaned.includes("\\") || cleaned.includes("\0")) return null;
  const rawSegs = cleaned.split("/").filter(Boolean);
  if (rawSegs.some((s) => s === "." || s === ".." || s.startsWith("."))) return null;

  const exts = [".ts", ".mjs", ".js"];
  const tryFile = (relPath) => {
    const abs = path.resolve(realApi, relPath);
    if (!abs.startsWith(realApi + path.sep)) return null;
    if (!fs.existsSync(abs)) return null;
    let real;
    try {
      real = fs.realpathSync(abs);
    } catch {
      return null;
    }
    if (!real.startsWith(realApi + path.sep)) return null;
    const base = path.basename(real);
    if (base.startsWith(".") || base.startsWith("_") || base.endsWith(".d.ts")) return null;
    return fs.statSync(real).isFile() ? real : null;
  };

  if (rawSegs.length === 0) {
    for (const ext of exts) {
      const hit = tryFile("index" + ext);
      if (hit) return { file: hit, subpath: "/" };
    }
    return null;
  }

  for (let len = rawSegs.length; len >= 1; len--) {
    const prefix = rawSegs.slice(0, len);
    const rest = rawSegs.slice(len);
    const subpath = rest.length ? "/" + rest.join("/") : "/";
    const joined = prefix.join(path.sep);
    for (const ext of exts) {
      const exact = tryFile(joined + ext);
      if (exact) return { file: exact, subpath };
    }
    for (const ext of exts) {
      const idx = tryFile(path.join(joined, "index" + ext));
      if (idx) return { file: idx, subpath };
    }
  }

  const rootSubpath = "/" + rawSegs.join("/");
  for (const ext of exts) {
    const hit = tryFile("index" + ext);
    if (hit) return { file: hit, subpath: rootSubpath };
  }
  return null;
}

async function loadHandler(file) {
  const cached = modules.get(file);
  if (cached) return cached;
  const mod = await import(pathToFileURL(file).href);
  modules.set(file, mod);
  return mod;
}

function headersObject(h) {
  const out = {};
  if (!h) return out;
  h.forEach((v, k) => { out[k.toLowerCase()] = v; });
  return out;
}

async function normalizeResult(res) {
  if (res instanceof Response) {
    const hdrs = headersObject(res.headers);
    const ct = hdrs["content-type"] || "";
    let body = null;
    if (res.status !== 204 && res.status !== 304) {
      const txt = await res.text();
      if (ct.includes("application/json") || ct.includes("+json")) {
        try { body = txt ? JSON.parse(txt) : null; } catch { body = txt; }
      } else {
        try { body = txt && (txt.startsWith("{") || txt.startsWith("[")) ? JSON.parse(txt) : txt; } catch { body = txt; }
      }
    }
    return { status: res.status, ok: res.ok, headers: hdrs, body };
  }
  if (res === undefined) {
    return { status: 204, ok: true, headers: {}, body: null };
  }
  return {
    status: 200,
    ok: true,
    headers: { "content-type": "application/json" },
    body: res,
  };
}

async function handleRpc(msg) {
  const id = msg.id;
  try {
    const method = String(msg.method || "GET").toUpperCase();
    const reqPath = String(msg.path || "/");
    const matched = resolveRoute(reqPath);
    if (!matched) {
      return {
        id,
        status: 404,
        ok: false,
        headers: { "content-type": "application/json" },
        body: { error: `No API route matched ${reqPath}` },
      };
    }
    const mod = await loadHandler(matched.file);
    const fn =
      (typeof mod[method] === "function" && mod[method]) ||
      (mod.default && typeof mod.default.fetch === "function" && mod.default.fetch.bind(mod.default)) ||
      (typeof mod.default === "function" && mod.default) ||
      null;
    if (!fn) {
      return {
        id,
        status: 405,
        ok: false,
        headers: { "content-type": "application/json" },
        body: { error: `Method ${method} is not handled by ${reqPath}` },
      };
    }

    const query = msg.query && typeof msg.query === "object" ? msg.query : {};
    const url = new URL("http://webacp.local" + (reqPath.startsWith("/") ? reqPath : "/" + reqPath));
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }

    const reqHeaders = new Headers();
    if (msg.headers && typeof msg.headers === "object") {
      for (const [k, v] of Object.entries(msg.headers)) {
        if (typeof v === "string") reqHeaders.set(k, v);
      }
    }
    let reqBody;
    if (method !== "GET" && method !== "HEAD" && msg.body !== undefined && msg.body !== null) {
      if (typeof msg.body === "string") {
        reqBody = msg.body;
      } else {
        reqBody = JSON.stringify(msg.body);
        if (!reqHeaders.has("content-type")) {
          reqHeaders.set("content-type", "application/json");
        }
      }
    }
    const req = new Request(url.toString(), { method, headers: reqHeaders, body: reqBody });

    const ctx = {
      workspace,
      dataDir,
      filesDir,
      app: { name: appName, origin: appOrigin || null },
      method,
      path: url.pathname,
      subpath: matched.subpath,
      query: Object.fromEntries(url.searchParams.entries()),
      params: Object.fromEntries(url.searchParams.entries()),
      body: msg.body ?? null,
      db: openDb,
      json: (data, status = 200) => Response.json(data, { status }),
      error: (status = 400, message = "Error") => Response.json({ error: String(message) }, { status }),
    };

    const result = await fn(req, ctx);
    const out = await normalizeResult(result);
    return { id, ...out };
  } catch (err) {
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
    return {
      id,
      status,
      ok: false,
      headers: { "content-type": "application/json" },
      body: { error: err instanceof Error ? err.message : String(err) },
    };
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line || !line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.cmd === "shutdown") {
    closeAllDbs();
    process.exit(0);
  }
  const reply = await handleRpc(msg);
  writeOut(JSON.stringify(reply) + "\n");
});
rl.on("close", () => {
  closeAllDbs();
  process.exit(0);
});
"###;

#[derive(Debug, Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct ApiCall {
    pub path: String,
    pub method: Option<String>,
    pub query: Option<HashMap<String, String>>,
    pub headers: Option<HashMap<String, String>>,
    pub body: Option<Value>,
}

impl Default for ApiCall {
    fn default() -> Self {
        Self {
            path: "/".into(),
            method: None,
            query: None,
            headers: None,
            body: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiResponse {
    pub status: u16,
    pub ok: bool,
    pub headers: HashMap<String, String>,
    pub body: Value,
}

pub fn find_bun(env: &ShellEnv) -> Option<PathBuf> {
    let exe_name = if cfg!(windows) { "bun.exe" } else { "bun" };
    for dir in std::env::split_paths(&env.path) {
        let cand = dir.join(exe_name);
        if cand.is_file() {
            return Some(cand);
        }
    }
    if let Some(home) = crate::device::home::home_dir() {
        let default_bun = home.join(".bun").join("bin").join(exe_name);
        if default_bun.is_file() {
            return Some(default_bun);
        }
    }
    None
}

pub fn list_routes(workspace: &Path, bun_available: bool) -> Result<Value, String> {
    let api_dir = workspace.join("api");
    let meta = match std::fs::symlink_metadata(&api_dir) {
        Ok(m) => m,
        Err(_) => {
            return Ok(json!({
                "available": false,
                "bun": bun_available,
                "routes": [],
            }));
        }
    };
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Ok(json!({
            "available": false,
            "bun": bun_available,
            "routes": [],
        }));
    }

    let mut routes = Vec::new();
    collect_routes(&api_dir, &api_dir, 0, &mut routes);
    routes.sort_by(|a, b| a.0.cmp(&b.0));
    routes.truncate(MAX_ROUTES);
    let out: Vec<Value> = routes
        .into_iter()
        .map(|(route, file)| json!({ "path": route, "file": file }))
        .collect();
    Ok(json!({
        "available": bun_available && !out.is_empty(),
        "bun": bun_available,
        "routes": out,
    }))
}

fn collect_routes(root: &Path, dir: &Path, depth: usize, out: &mut Vec<(String, String)>) {
    if depth > MAX_ROUTE_DEPTH || out.len() >= MAX_ROUTES {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut items: Vec<_> = entries.filter_map(Result::ok).collect();
    items.sort_by_key(|e| e.file_name());
    for entry in items {
        if out.len() >= MAX_ROUTES {
            return;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let path = entry.path();
        if ft.is_dir() {
            collect_routes(root, &path, depth + 1, out);
            continue;
        }
        if !ft.is_file() || name.starts_with('_') || name.ends_with(".d.ts") {
            continue;
        }
        let Some(stem) = name
            .strip_suffix(".ts")
            .or_else(|| name.strip_suffix(".mjs"))
            .or_else(|| name.strip_suffix(".js"))
        else {
            continue;
        };
        let Ok(rel) = path.strip_prefix(root) else {
            continue;
        };
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let mut route_parts: Vec<String> = rel
            .parent()
            .into_iter()
            .flat_map(Path::components)
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        if stem != "index" {
            route_parts.push(stem.to_string());
        }
        let route = if route_parts.is_empty() {
            "/".to_string()
        } else {
            format!("/{}", route_parts.join("/"))
        };
        out.push((route, rel_str));
    }
}

fn api_dir_stamp(root: &Path) -> u64 {
    use std::hash::{DefaultHasher, Hash as _, Hasher as _};
    let mut entries = Vec::new();
    collect_stamp_entries(root, 0, &mut entries);
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut h = DefaultHasher::new();
    for (rel, ns, len) in entries {
        rel.hash(&mut h);
        ns.hash(&mut h);
        len.hash(&mut h);
    }
    h.finish()
}

fn collect_stamp_entries(dir: &Path, depth: usize, out: &mut Vec<(String, u128, u64)>) {
    use std::time::UNIX_EPOCH;
    if depth > MAX_ROUTE_DEPTH || out.len() >= 256 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_symlink() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.starts_with('.') || name == "node_modules" {
            continue;
        }
        let p = entry.path();
        if ft.is_dir() {
            collect_stamp_entries(&p, depth + 1, out);
        } else if ft.is_file()
            && (name.ends_with(".ts") || name.ends_with(".mjs") || name.ends_with(".js"))
        {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let ns = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            out.push((p.to_string_lossy().into_owned(), ns, meta.len()));
        }
    }
}

struct AppWorker {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    stderr_tail: Arc<std::sync::Mutex<Vec<String>>>,
    next_id: u64,
    stamp: u64,
    last_used: Instant,
}

impl AppWorker {
    async fn spawn(
        bun: &Path,
        env: &ShellEnv,
        workspace: &Path,
        app_name: &str,
        app_origin: Option<&str>,
    ) -> anyhow::Result<Self> {
        let mut cmd = Command::new(bun);
        cmd.arg("--no-install")
            .arg("-e")
            .arg(RUNNER_JS)
            .current_dir(workspace)
            .env("PATH", &env.path)
            .env("WEBACP_API_WORKSPACE", workspace)
            .env("WEBACP_API_APP_NAME", app_name)
            .env("WEBACP_API_APP_ORIGIN", app_origin.unwrap_or(""))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        for (k, v) in &env.extra {
            cmd.env(k, v);
        }
        #[cfg(unix)]
        cmd.process_group(0);

        let mut child = cmd.spawn()?;
        let stdin = child.stdin.take().expect("piped stdin");
        let stdout = BufReader::new(child.stdout.take().expect("piped stdout"));
        let stderr_tail = Arc::new(std::sync::Mutex::new(Vec::new()));
        if let Some(stderr) = child.stderr.take() {
            let ws_name = workspace
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("app")
                .to_string();
            let tail = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    tracing::debug!(app = %ws_name, "api stderr: {line}");
                    let mut buf = tail.lock().unwrap();
                    if buf.len() >= 12 {
                        buf.remove(0);
                    }
                    buf.push(line);
                }
            });
        }
        Ok(Self {
            child,
            stdin,
            stdout,
            stderr_tail,
            next_id: 1,
            stamp: 0,
            last_used: Instant::now(),
        })
    }

    async fn call(&mut self, mut payload: Value) -> anyhow::Result<ApiResponse> {
        let id = self.next_id;
        self.next_id += 1;
        payload["id"] = json!(id);
        let mut line = serde_json::to_string(&payload)?;
        if line.len() > MAX_REQUEST_BYTES {
            anyhow::bail!(
                "API request exceeds {} MB limit",
                MAX_REQUEST_BYTES / (1024 * 1024)
            );
        }
        line.push('\n');
        self.stdin.write_all(line.as_bytes()).await?;
        self.stdin.flush().await?;

        let mut raw = String::new();
        let n = self.stdout.read_line(&mut raw).await?;
        if n == 0 {
            let tail = self.stderr_tail.lock().unwrap().join(" | ");
            if tail.is_empty() {
                anyhow::bail!("Bun API worker exited unexpectedly");
            }
            anyhow::bail!("Bun API worker exited unexpectedly: {tail}");
        }
        if raw.len() > MAX_RESPONSE_BYTES {
            anyhow::bail!(
                "API response exceeds {} MB limit",
                MAX_RESPONSE_BYTES / (1024 * 1024)
            );
        }
        let parsed: Value = serde_json::from_str(raw.trim_end())?;
        if parsed["id"].as_u64() != Some(id) {
            anyhow::bail!("API worker framing mismatch");
        }
        self.last_used = Instant::now();
        let status = parsed["status"].as_u64().unwrap_or(200).clamp(100, 599) as u16;
        let ok = parsed["ok"]
            .as_bool()
            .unwrap_or((200..300).contains(&status));
        let headers: HashMap<String, String> = parsed["headers"]
            .as_object()
            .map(|o| {
                o.iter()
                    .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                    .collect()
            })
            .unwrap_or_default();
        let body = parsed.get("body").cloned().unwrap_or(Value::Null);
        Ok(ApiResponse {
            status,
            ok,
            headers,
            body,
        })
    }

    async fn shutdown(mut self) {
        let _ = self.stdin.write_all(b"{\"cmd\":\"shutdown\"}\n").await;
        let _ = self.stdin.flush().await;
        drop(self.stdin);
        let exited = tokio::time::timeout(Duration::from_millis(400), self.child.wait()).await;
        if !matches!(exited, Ok(Ok(_))) {
            #[cfg(unix)]
            if let Some(pid) = self.child.id() {
                unsafe { libc::killpg(pid as libc::pid_t, libc::SIGKILL) };
            }
            let _ = self.child.kill().await;
            let _ = self.child.wait().await;
        }
    }
}

type WorkerSlot = Arc<Mutex<Option<AppWorker>>>;
type WorkerMap = Arc<Mutex<HashMap<PathBuf, WorkerSlot>>>;

#[derive(Default)]
pub struct ApiRuntime {
    workers: WorkerMap,
    reaper_started: AtomicBool,
}

impl ApiRuntime {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    fn ensure_reaper(self: &Arc<Self>) {
        if self.reaper_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let runtime = Arc::clone(self);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(REAP_INTERVAL);
            loop {
                tick.tick().await;
                let slots: Vec<WorkerSlot> = {
                    let map = runtime.workers.lock().await;
                    map.values().cloned().collect()
                };
                for slot in slots {
                    let mut guard = slot.lock().await;
                    let idle = guard
                        .as_ref()
                        .is_some_and(|w| w.last_used.elapsed() >= IDLE_HIBERNATE);
                    if idle && let Some(worker) = guard.take() {
                        worker.shutdown().await;
                    }
                }
            }
        });
    }

    pub async fn call(
        self: &Arc<Self>,
        env: &ShellEnv,
        workspace: &Path,
        app_name: &str,
        app_origin: Option<&str>,
        req: ApiCall,
    ) -> Result<ApiResponse, String> {
        let bun = find_bun(env).ok_or_else(|| {
            "Bun is not installed on this computer (required for app APIs in api/)".to_string()
        })?;
        let path = validate_req_path(&req.path)?;
        let method = normalize_method(req.method.as_deref(), req.body.is_some())?;
        let ws = workspace
            .canonicalize()
            .unwrap_or_else(|_| workspace.to_path_buf());
        if !ws.join("api").is_dir() {
            return Ok(ApiResponse {
                status: 404,
                ok: false,
                headers: HashMap::from([("content-type".into(), "application/json".into())]),
                body: json!({ "error": format!("No api/ folder in {} yet", ws.display()) }),
            });
        }
        self.ensure_reaper();

        let slot = {
            let mut map = self.workers.lock().await;
            map.entry(ws.clone())
                .or_insert_with(|| Arc::new(Mutex::new(None)))
                .clone()
        };
        let stamp = api_dir_stamp(&ws.join("api"));
        let mut guard = slot.lock().await;
        if let Some(worker) = guard.as_mut()
            && (worker.stamp != stamp || matches!(worker.child.try_wait(), Ok(Some(_)) | Err(_)))
            && let Some(stale) = guard.take()
        {
            stale.shutdown().await;
        }
        if guard.is_none() {
            let mut worker = AppWorker::spawn(&bun, env, &ws, app_name, app_origin)
                .await
                .map_err(|e| format!("failed to start Bun API worker: {e}"))?;
            worker.stamp = stamp;
            *guard = Some(worker);
        }

        let payload = json!({
            "method": method,
            "path": path,
            "query": req.query.unwrap_or_default(),
            "headers": req.headers.unwrap_or_default(),
            "body": req.body,
        });
        let worker = guard.as_mut().expect("worker initialized");
        let outcome = tokio::time::timeout(REQUEST_TIMEOUT, worker.call(payload)).await;
        match outcome {
            Ok(Ok(res)) => Ok(res),
            Ok(Err(err)) => {
                if let Some(dead) = guard.take() {
                    dead.shutdown().await;
                }
                Err(format!("app API call failed: {err}"))
            }
            Err(_) => {
                if let Some(timed_out) = guard.take() {
                    timed_out.shutdown().await;
                }
                Err(format!(
                    "app API call `{method} {path}` timed out after {} s",
                    REQUEST_TIMEOUT.as_secs()
                ))
            }
        }
    }

    pub async fn stop_workspace(&self, workspace: &Path) {
        let ws = workspace
            .canonicalize()
            .unwrap_or_else(|_| workspace.to_path_buf());
        let slot = self.workers.lock().await.remove(&ws);
        if let Some(slot) = slot {
            let mut guard = slot.lock().await;
            if let Some(worker) = guard.take() {
                worker.shutdown().await;
            }
        }
    }

    pub async fn stop_all(&self) {
        let slots: Vec<WorkerSlot> = {
            let mut map = self.workers.lock().await;
            map.drain().map(|(_, v)| v).collect()
        };
        for slot in slots {
            let mut guard = slot.lock().await;
            if let Some(worker) = guard.take() {
                worker.shutdown().await;
            }
        }
    }
}

fn validate_req_path(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 512 {
        return Err("`path` must be 1–512 characters".into());
    }
    if trimmed.contains(['\\', '\0']) {
        return Err("`path` contains invalid characters".into());
    }
    let path_only = trimmed.split(['?', '#']).next().unwrap_or("");
    for seg in path_only.split('/').filter(|s| !s.is_empty()) {
        if seg == "." || seg == ".." || seg.starts_with('.') {
            return Err("`path` cannot traverse or reach hidden routes".into());
        }
    }
    if trimmed.starts_with('/') {
        Ok(trimmed.to_string())
    } else {
        Ok(format!("/{trimmed}"))
    }
}

fn normalize_method(raw: Option<&str>, has_body: bool) -> Result<&'static str, String> {
    match raw.map(|s| s.trim().to_ascii_uppercase()).as_deref() {
        None => Ok(if has_body { "POST" } else { "GET" }),
        Some("GET") => Ok("GET"),
        Some("POST") => Ok("POST"),
        Some("PUT") => Ok("PUT"),
        Some("PATCH") => Ok("PATCH"),
        Some("DELETE") => Ok("DELETE"),
        Some("HEAD") => Ok("HEAD"),
        Some(other) => Err(format!("unsupported HTTP method {other:?}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn executes_sqlite_endpoints_hot_reloads_and_isolates_logs() {
        let env = ShellEnv {
            path: std::env::var_os("PATH").unwrap_or_default(),
            extra: Vec::new(),
        };
        if find_bun(&env).is_none() {
            // Skip gracefully on hosts without bun installed.
            return;
        }
        let dir = std::env::temp_dir().join(format!("webacp-api-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("api")).unwrap();
        std::fs::create_dir_all(dir.join("data")).unwrap();

        std::fs::write(
            dir.join("api/todos.ts"),
            r#"
export async function GET(_req: Request, ctx: any) {
  console.log("debug log must not corrupt stdout");
  const db = ctx.db("todos.sqlite");
  db.run("CREATE TABLE IF NOT EXISTS todos (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)");
  const rows = db.query("SELECT id, title FROM todos ORDER BY id").all();
  return { version: 1, rows };
}

export async function POST(req: Request, ctx: any) {
  const payload = await req.json();
  const db = ctx.db("todos.sqlite");
  db.run("CREATE TABLE IF NOT EXISTS todos (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL)");
  db.query("INSERT INTO todos (title) VALUES (?)").run(String(payload.title || "Untitled"));
  const rows = db.query("SELECT id, title FROM todos ORDER BY id").all();
  return ctx.json({ created: true, count: rows.length, rows }, 201);
}
"#,
        )
        .unwrap();

        let listed = list_routes(&dir, true).unwrap();
        assert_eq!(listed["available"], true);
        assert_eq!(listed["routes"][0]["path"], "/todos");

        let runtime = ApiRuntime::new();
        let created = runtime
            .call(
                &env,
                &dir,
                "Test App",
                Some("http://localhost:5280"),
                ApiCall {
                    path: "/todos".into(),
                    method: Some("POST".into()),
                    body: Some(json!({ "title": "Buy milk" })),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(created.status, 201);
        assert!(created.ok);
        assert_eq!(created.body["count"], 1);
        assert_eq!(created.body["rows"][0]["title"], "Buy milk");

        // Verify hot-reload when the file is updated with a newer mtime.
        std::thread::sleep(Duration::from_millis(20));
        std::fs::write(
            dir.join("api/todos.ts"),
            r#"
export async function GET(_req: Request, ctx: any) {
  const db = ctx.db("todos.sqlite");
  const rows = db.query("SELECT id, title FROM todos ORDER BY id").all();
  return { version: 2, rows };
}
"#,
        )
        .unwrap();

        let fetched = runtime
            .call(
                &env,
                &dir,
                "Test App",
                Some("http://localhost:5280"),
                ApiCall {
                    path: "/todos".into(),
                    method: Some("GET".into()),
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        assert_eq!(fetched.status, 200);
        assert_eq!(fetched.body["version"], 2);
        assert_eq!(fetched.body["rows"][0]["title"], "Buy milk");

        // Traversal is rejected cleanly.
        assert!(
            runtime
                .call(
                    &env,
                    &dir,
                    "Test App",
                    None,
                    ApiCall {
                        path: "/../secret".into(),
                        ..Default::default()
                    }
                )
                .await
                .is_err()
        );

        runtime.stop_all().await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
