//! The local MCP endpoint for page tools (`docs/DESIGN.md` §6).
//!
//! One HTTP server on 127.0.0.1 for the whole device. Each agent run has
//! its own slot and path, `/mcp/<secret>/<slot>`, with a random secret, so
//! only processes on this machine that were handed the URL can call it. The
//! slot outlives the browser channel: a resumed run keeps its tools.
//!
//! - `tools/call` goes to the run's channel, which asks the page. From a
//!   client that accepts `text/event-stream` it is answered on a stream: a
//!   keep-alive comment every [`KEEPALIVE`], a progress notification every
//!   [`PROGRESS_EVERY`] when the client gave a progress token, then the
//!   result. Agents give up on a plain JSON call after about 60 s (Claude
//!   Code and Codex, measured in M0); progress resets that clock.
//! - `notifications/cancelled`, or the agent dropping the stream, cancels
//!   the call; the page is told (`_webacp/tools/cancel`).
//! - `GET` opens the slot's stream of `notifications/tools/list_changed`,
//!   sent when the page registers new tools.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc, oneshot};
use webacp_proto::codes::rpc::METHOD_NOT_FOUND;

use crate::rpc;

/// How long a page tool may run.
pub const CALL_TIMEOUT: Duration = Duration::from_secs(600);
/// Text results are cut to this many bytes (the agent's context is finite).
pub const MAX_TEXT: usize = 100 * 1024;
/// JSON-RPC's "the message is not JSON" (MCP's own, not the page protocol's).
const PARSE_ERROR: i64 = -32700;
const KEEPALIVE: Duration = Duration::from_secs(2);
const PROGRESS_EVERY: Duration = Duration::from_secs(10);

pub struct ToolCall {
    pub name: String,
    pub arguments: Value,
    pub reply: oneshot::Sender<Result<Value, String>>,
    /// Fires if the agent cancels the call.
    pub cancelled: oneshot::Receiver<()>,
}

/// Folders an agent run's built-in `read_document` tool may read from.
#[derive(Clone)]
pub struct DocScope {
    pub roots: Vec<PathBuf>,
    pub workspace: Option<PathBuf>,
    pub cwd: Option<PathBuf>,
    pub home_dir: PathBuf,
}

struct Slot {
    /// Per-slot CSPRNG capability token so an agent on one slot cannot reach another.
    secret: String,
    tools: Vec<Value>,
    /// What the page tells the agent about its tools (MCP `instructions`).
    instructions: Option<String>,
    /// The rules of the app folder the run's session is in (§11), told
    /// before anything else.
    workspace: Option<String>,
    doc_scope: Option<DocScope>,
    calls: mpsc::UnboundedSender<ToolCall>,
    changes: broadcast::Sender<()>,
}

pub struct Hub {
    port: u16,
    next_slot: AtomicU64,
    slots: Mutex<HashMap<u64, Slot>>,
    /// Calls in flight, by (slot, the agent's request id): their cancel.
    inflight: Mutex<HashMap<(u64, String), oneshot::Sender<()>>>,
}

/// A run's registration; dropping it removes the slot.
pub struct SlotGuard {
    hub: Arc<Hub>,
    slot: u64,
}

impl SlotGuard {
    /// What the slot's server offers an agent now, for the record of what
    /// the device gave it (`crate::context::ledger`): the folder's rules,
    /// the page's instructions and the tools; none when it offers nothing.
    pub fn offered(&self) -> Option<Value> {
        let slots = self.hub.slots.lock().unwrap();
        let entry = slots.get(&self.slot)?;
        if entry.tools.is_empty() && entry.workspace.is_none() && entry.instructions.is_none() {
            return None;
        }
        let mut tools = entry.tools.clone();
        if entry.doc_scope.is_some()
            && !tools
                .iter()
                .any(|t| t.get("name").and_then(Value::as_str) == Some(READ_DOCUMENT_NAME))
        {
            tools.insert(0, read_document_schema());
        }
        Some(json!({
            "what": "offer",
            "workspace": entry.workspace,
            "page": entry.instructions,
            "tools": tools,
        }))
    }
}

impl Drop for SlotGuard {
    fn drop(&mut self) {
        self.hub.slots.lock().unwrap().remove(&self.slot);
    }
}

impl Hub {
    pub async fn start() -> anyhow::Result<Arc<Hub>> {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await?;
        let hub = Arc::new(Hub {
            port: listener.local_addr()?.port(),
            next_slot: AtomicU64::new(1),
            slots: Mutex::new(HashMap::new()),
            inflight: Mutex::new(HashMap::new()),
        });
        let app = Router::new()
            .route(
                "/mcp/{secret}/{slot}",
                post(handle).get(changes_stream).delete(end_session),
            )
            .with_state(hub.clone());
        tokio::spawn(async move {
            if let Err(error) = axum::serve(listener, app).await {
                tracing::error!("local MCP endpoint stopped: {error}");
            }
        });
        Ok(hub)
    }

    /// A hub that serves nothing (tests of runs that call no tools).
    #[cfg(test)]
    pub fn detached() -> Arc<Hub> {
        Arc::new(Hub {
            port: 0,
            next_slot: AtomicU64::new(1),
            slots: Mutex::new(HashMap::new()),
            inflight: Mutex::new(HashMap::new()),
        })
    }

    /// The agent of `slot` calls page tool `name` (tests): its answer, and
    /// the agent's cancel.
    #[cfg(test)]
    pub fn agent_calls(
        &self,
        slot: u64,
        name: &str,
        arguments: Value,
    ) -> (
        oneshot::Receiver<Result<Value, String>>,
        oneshot::Sender<()>,
    ) {
        let (reply, answer) = oneshot::channel();
        let (cancel, cancelled) = oneshot::channel();
        if let Some(entry) = self.slots.lock().unwrap().get(&slot) {
            let _ = entry.calls.send(ToolCall {
                name: name.into(),
                arguments,
                reply,
                cancelled,
            });
        }
        (answer, cancel)
    }

    /// The tools the agent of `slot` sees (tests).
    #[cfg(test)]
    pub fn tools_of(&self, slot: u64) -> Vec<Value> {
        self.slots
            .lock()
            .unwrap()
            .get(&slot)
            .map(|s| s.tools.clone())
            .unwrap_or_default()
    }

    pub fn new_slot(&self) -> u64 {
        self.next_slot.fetch_add(1, Ordering::SeqCst)
    }

    pub fn url(&self, slot: u64) -> String {
        let secret = self
            .slots
            .lock()
            .unwrap()
            .get(&slot)
            .map(|s| s.secret.clone())
            .unwrap_or_default();
        format!("http://127.0.0.1:{}/mcp/{secret}/{slot}", self.port)
    }

    pub fn register(self: &Arc<Self>, slot: u64) -> (SlotGuard, mpsc::UnboundedReceiver<ToolCall>) {
        let (calls, rx) = mpsc::unbounded_channel();
        let (changes, _) = broadcast::channel(4);
        self.slots.lock().unwrap().insert(
            slot,
            Slot {
                secret: if self.port == 0 {
                    String::new()
                } else {
                    random_hex(32)
                },
                tools: Vec::new(),
                instructions: None,
                workspace: None,
                doc_scope: None,
                calls,
                changes,
            },
        );
        (
            SlotGuard {
                hub: self.clone(),
                slot,
            },
            rx,
        )
    }

    pub fn set_tools(&self, slot: u64, tools: Vec<Value>) {
        if let Some(entry) = self.slots.lock().unwrap().get_mut(&slot) {
            let changed = entry.tools != tools;
            entry.tools = tools;
            if changed {
                let _ = entry.changes.send(());
            }
        }
    }

    pub fn set_instructions(&self, slot: u64, instructions: Option<String>) {
        if let Some(entry) = self.slots.lock().unwrap().get_mut(&slot) {
            entry.instructions = instructions;
        }
    }

    pub fn set_workspace(&self, slot: u64, rules: Option<String>) {
        if let Some(entry) = self.slots.lock().unwrap().get_mut(&slot) {
            entry.workspace = rules;
        }
    }

    pub fn set_doc_scope(&self, slot: u64, scope: DocScope) {
        if let Some(entry) = self.slots.lock().unwrap().get_mut(&slot) {
            entry.doc_scope = Some(scope);
        }
    }

    pub fn has_tools(&self, slot: u64) -> bool {
        self.slots
            .lock()
            .unwrap()
            .get(&slot)
            .is_some_and(|s| !s.tools.is_empty())
    }

    fn cancel(&self, slot: u64, request: &Value) {
        if let Some(cancel) = self
            .inflight
            .lock()
            .unwrap()
            .remove(&(slot, request.to_string()))
        {
            let _ = cancel.send(());
        }
    }
}

fn local_request_ok(port: u16, headers: &HeaderMap) -> bool {
    if headers.contains_key(header::ORIGIN) {
        return false;
    }
    if let Some(host) = headers.get(header::HOST).and_then(|v| v.to_str().ok()) {
        let ok = host == format!("127.0.0.1:{port}")
            || host == format!("localhost:{port}")
            || host == format!("[::1]:{port}");
        if !ok {
            return false;
        }
    }
    true
}

fn ct_eq(a: &str, b: &str) -> bool {
    let (a, b) = (a.as_bytes(), b.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// `GET`: the slot's stream of tool-list changes, kept alive with comments.
async fn changes_stream(
    State(hub): State<Arc<Hub>>,
    Path((secret, slot)): Path<(String, u64)>,
    headers: HeaderMap,
) -> Response {
    if !local_request_ok(hub.port, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(mut changes) = hub
        .slots
        .lock()
        .unwrap()
        .get(&slot)
        .filter(|s| ct_eq(&secret, &s.secret))
        .map(|s| s.changes.subscribe())
    else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (tx, rx) = mpsc::channel::<String>(4);
    tokio::spawn(async move {
        let mut keepalive = tokio::time::interval(Duration::from_secs(15));
        loop {
            let chunk = tokio::select! {
                change = changes.recv() => match change {
                    Ok(()) | Err(broadcast::error::RecvError::Lagged(_)) => {
                        let note = rpc::bare_notification("notifications/tools/list_changed");
                        format!("event: message\ndata: {note}\n\n")
                    }
                    Err(broadcast::error::RecvError::Closed) => return,
                },
                _ = keepalive.tick() => ": keep-alive\n\n".to_string(),
            };
            if tx.send(chunk).await.is_err() {
                return;
            }
        }
    });
    sse(rx)
}

fn sse(rx: mpsc::Receiver<String>) -> Response {
    let body = futures_util::stream::unfold(rx, |mut rx| async move {
        rx.recv()
            .await
            .map(|chunk| (Ok::<_, std::convert::Infallible>(chunk), rx))
    });
    Response::builder()
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from_stream(body))
        .expect("a valid response")
}

async fn end_session() -> StatusCode {
    StatusCode::OK
}

async fn handle(
    State(hub): State<Arc<Hub>>,
    Path((secret, slot)): Path<(String, u64)>,
    headers: HeaderMap,
    body: String,
) -> Response {
    if !local_request_ok(hub.port, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let allowed = hub
        .slots
        .lock()
        .unwrap()
        .get(&slot)
        .is_some_and(|s| ct_eq(&secret, &s.secret));
    if !allowed {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Ok(message) = serde_json::from_str::<Value>(&body) else {
        return rpc_error(Value::Null, PARSE_ERROR, "Parse error");
    };
    let Some(method) = message.get("method").and_then(Value::as_str) else {
        // A response or something else this server never asked for.
        return StatusCode::ACCEPTED.into_response();
    };
    let params = message.get("params").cloned().unwrap_or(Value::Null);
    let Some(id) = message.get("id").cloned() else {
        // A notification.
        if method == "notifications/cancelled"
            && let Some(request) = params.get("requestId")
        {
            hub.cancel(slot, request);
        }
        return StatusCode::ACCEPTED.into_response();
    };
    let result = match method {
        "initialize" => {
            let (page, workspace, tools, has_docs) = hub
                .slots
                .lock()
                .unwrap()
                .get(&slot)
                .map(|s| {
                    (
                        s.instructions.clone(),
                        s.workspace.clone(),
                        !s.tools.is_empty(),
                        s.doc_scope.is_some(),
                    )
                })
                .unwrap_or_default();
            let mut parts = Vec::new();
            if let Some(workspace) = workspace {
                parts.push(workspace);
            }
            if has_docs {
                parts.push(DOCS_NOTE.to_string());
            }
            if tools {
                parts.push(TOOLS_NOTE.to_string());
            }
            if let Some(page) = page {
                parts.push(format!("The page says:\n{page}"));
            }
            let instructions = parts.join("\n\n");
            json!({
                "protocolVersion": params.get("protocolVersion").cloned().unwrap_or(json!("2025-06-18")),
                "capabilities": { "tools": { "listChanged": true } },
                "serverInfo": { "name": "webacp", "version": env!("CARGO_PKG_VERSION") },
                "instructions": instructions,
            })
        }
        "ping" => json!({}),
        "tools/list" => {
            let slots = hub.slots.lock().unwrap();
            let Some(entry) = slots.get(&slot) else {
                return StatusCode::NOT_FOUND.into_response();
            };
            let mut tools = entry.tools.clone();
            if entry.doc_scope.is_some()
                && !tools
                    .iter()
                    .any(|t| t.get("name").and_then(Value::as_str) == Some(READ_DOCUMENT_NAME))
            {
                tools.insert(0, read_document_schema());
            }
            json!({ "tools": tools })
        }
        "tools/call" => {
            let streams = headers
                .get(header::ACCEPT)
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.contains("text/event-stream"));
            if streams {
                return stream_call(hub, slot, id, params);
            }
            call_tool(&hub, slot, &id, &params).await
        }
        _ => return rpc_error(id, METHOD_NOT_FOUND, "Method not found"),
    };
    axum::Json(rpc::result(id, result)).into_response()
}

async fn call_tool(hub: &Hub, slot: u64, request: &Value, params: &Value) -> Value {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    let arguments = params.get("arguments").cloned().unwrap_or(json!({}));
    if name == READ_DOCUMENT_NAME {
        let built_in_scope = hub.slots.lock().unwrap().get(&slot).and_then(|s| {
            let overridden = s
                .tools
                .iter()
                .any(|t| t.get("name").and_then(Value::as_str) == Some(READ_DOCUMENT_NAME));
            (!overridden).then(|| s.doc_scope.clone()).flatten()
        });
        if let Some(scope) = built_in_scope {
            return call_read_document(scope, arguments).await;
        }
    }
    let (reply, answer) = oneshot::channel();
    let (cancel, cancelled) = oneshot::channel();
    let key = (slot, request.to_string());
    hub.inflight.lock().unwrap().insert(key.clone(), cancel);
    let sent = hub.slots.lock().unwrap().get(&slot).is_some_and(|s| {
        s.calls
            .send(ToolCall {
                name: name.clone(),
                arguments,
                reply,
                cancelled,
            })
            .is_ok()
    });
    let result = if !sent {
        error_result(&format!(
            "webacp: the web page that provides `{name}` is gone"
        ))
    } else {
        match tokio::time::timeout(CALL_TIMEOUT, answer).await {
            Ok(Ok(Ok(result))) => limit_text(result),
            Ok(Ok(Err(message))) => error_result(&format!(
                "webacp: `{name}` failed in the web page: {message}"
            )),
            Ok(Err(_)) => error_result(&format!(
                "webacp: the web page closed before `{name}` finished"
            )),
            Err(_) => {
                hub.cancel(slot, request);
                error_result(&format!(
                    "webacp: `{name}` did not finish within {} s",
                    CALL_TIMEOUT.as_secs()
                ))
            }
        }
    };
    hub.inflight.lock().unwrap().remove(&key);
    result
}

/// Answer a `tools/call` on an SSE stream (see the module docs). If the
/// agent drops the stream, the call is cancelled.
fn stream_call(hub: Arc<Hub>, slot: u64, id: Value, params: Value) -> Response {
    let token = params
        .get("_meta")
        .and_then(|m| m.get("progressToken"))
        .cloned();
    let (tx, rx) = mpsc::channel::<String>(16);
    tokio::spawn(async move {
        let call = call_tool(&hub, slot, &id, &params);
        tokio::pin!(call);
        let mut keepalive = tokio::time::interval(KEEPALIVE);
        let mut progress = tokio::time::interval(PROGRESS_EVERY);
        progress.tick().await; // the first tick is immediate
        let mut beats = 0u64;
        let result = loop {
            let chunk = tokio::select! {
                result = &mut call => break result,
                _ = keepalive.tick() => ": keep-alive\n\n".to_string(),
                _ = progress.tick(), if token.is_some() => {
                    beats += 1;
                    let note = rpc::notification("notifications/progress", json!({
                        "progressToken": token, "progress": beats,
                        "message": "Waiting for the web page" }));
                    format!("event: message\ndata: {note}\n\n")
                }
            };
            if tx.send(chunk).await.is_err() {
                hub.cancel(slot, &id); // the agent went away
                return;
            }
        };
        let answer = rpc::result(&id, result);
        let _ = tx.send(format!("event: message\ndata: {answer}\n\n")).await;
    });
    sse(rx)
}

fn error_result(text: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": true })
}

const READ_DOCUMENT_NAME: &str = "read_document";

/// The device's own sentences in its server's instructions, after the
/// folder's rules and before what the page says (`crate::context::account`
/// tells them from the app's words around them).
pub const DOCS_NOTE: &str = "Built-in local document reader (`read_document`): extracts structured Markdown/tables from local PDF, Word (.docx/.doc), Excel (.xlsx/.xls/.xlsb/.ods), and PowerPoint (.pptx/.ppt) files with page/sheet/row pagination and zero external Python or Office dependencies.";
pub const TOOLS_NOTE: &str =
    "Tools provided by the web app the person is using right now; they run in that page.";

fn read_document_schema() -> Value {
    json!({
        "name": READ_DOCUMENT_NAME,
        "description": "Extract clean Markdown and table structure from a local PDF, Word (.docx/.doc), Excel/ODS (.xlsx/.xls/.xlsb/.ods), or PowerPoint (.pptx/.ppt) document with pagination. Runs locally with zero external dependencies.",
        "inputSchema": {
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Path to the document file (relative to session folder, ~/..., or absolute inside shared folders)."
                },
                "pages": {
                    "type": "string",
                    "description": "Optional 1-based page or slide range, e.g. \"1-5\" or \"1,3,5-8\"."
                },
                "sheet": {
                    "type": "string",
                    "description": "Optional spreadsheet sheet name or 1-based sheet index."
                },
                "rows": {
                    "type": "string",
                    "description": "Optional 1-based row range for spreadsheets, e.g. \"1-100\"."
                },
                "maxChars": {
                    "type": "integer",
                    "description": "Optional maximum characters to return (default 48000, max 200000)."
                }
            },
            "required": ["path"]
        }
    })
}

async fn call_read_document(scope: DocScope, arguments: Value) -> Value {
    let raw = arguments
        .get("path")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if raw.is_empty() {
        return error_result("webacp: `path` is required");
    }
    let opts = crate::docs::ExtractOptions {
        pages: arguments
            .get("pages")
            .and_then(Value::as_str)
            .map(str::to_owned),
        sheet: arguments
            .get("sheet")
            .and_then(Value::as_str)
            .map(str::to_owned),
        rows: arguments
            .get("rows")
            .and_then(Value::as_str)
            .map(str::to_owned),
        max_chars: arguments
            .get("maxChars")
            .or_else(|| arguments.get("max_chars"))
            .and_then(Value::as_u64)
            .map(|n| n as usize),
    };
    let result = tokio::task::spawn_blocking(move || extract_scoped(&scope, &raw, &opts)).await;
    match result {
        Ok(Ok(doc)) => {
            let mut summary = Vec::new();
            summary.push(format!("format={}", doc.format));
            if let Some(pages) = doc.page_count {
                summary.push(format!("pages={pages}"));
            }
            if let Some(ref sheets) = doc.sheets {
                let names: Vec<String> = sheets
                    .iter()
                    .map(|s| format!("{} ({}×{})", s.name, s.total_rows, s.total_cols))
                    .collect();
                summary.push(format!("sheets=[{}]", names.join(", ")));
            }
            let mut text = format!("[read_document: {}]\n\n", summary.join(" · "));
            if !doc.markdown.is_empty() {
                text.push_str(&doc.markdown);
            }
            if let Some(ref hint) = doc.hint {
                text.push_str(&format!("\n\n[{hint}]"));
            }
            let structured = serde_json::to_value(&doc).ok();
            let mut out = json!({ "content": [{ "type": "text", "text": text }] });
            if let Some(Value::Object(map)) = structured {
                out["structuredContent"] = Value::Object(map);
            }
            limit_text(out)
        }
        Ok(Err(err)) => error_result(&format!("webacp: {err}")),
        Err(_) => error_result("webacp: document extraction worker stopped"),
    }
}

fn extract_scoped(
    scope: &DocScope,
    raw: &str,
    opts: &crate::docs::ExtractOptions,
) -> Result<crate::docs::ExtractedDoc, String> {
    let base = scope
        .cwd
        .clone()
        .or_else(|| scope.workspace.clone())
        .unwrap_or_default();
    let candidate = match raw
        .strip_prefix('~')
        .filter(|r| r.is_empty() || r.starts_with(['/', '\\']))
    {
        Some(rest) => crate::device::home::home_dir()
            .ok_or_else(|| "this computer has no home folder".to_string())?
            .join(rest.trim_start_matches(['/', '\\'])),
        None => crate::paths::named(&base, raw),
    };
    let mut folders = scope.roots.clone();
    if let Some(ref ws) = scope.workspace {
        folders.push(ws.clone());
    }
    let allow = crate::paths::Allow {
        hidden: true,
        up: true,
        missing: false,
    };
    let (file, _) = crate::paths::inside_any(&folders, &candidate, allow)
        .map_err(|_| format!("{raw:?} is not inside a shared folder or this app's workspace"))?;
    let in_ws = scope
        .workspace
        .as_ref()
        .is_some_and(|w| file.starts_with(w));
    let in_home = scope
        .home_dir
        .canonicalize()
        .is_ok_and(|h| file.starts_with(h));
    if (in_home && !in_ws) || crate::pages::channel::files::is_sensitive(&file) {
        return Err(format!(
            "{raw:?} may hold secrets and is blocked from reading"
        ));
    }
    crate::docs::extract_file(&file, opts).map_err(|e| format!("{e:#}"))
}

/// Make the page's result fit for any agent: a value that is not a
/// `CallToolResult` becomes its JSON text; `structuredContent` that no
/// text item carries is added as text (some agents show their model only
/// the text); every text item is cut to [`MAX_TEXT`] bytes, saying so.
fn limit_text(mut result: Value) -> Value {
    if !result.get("content").is_some_and(Value::is_array) {
        let structured = result.get("structuredContent").cloned();
        let is_error = result.get("isError").cloned();
        result = match structured {
            Some(structured) => json!({ "content": [], "structuredContent": structured }),
            None => json!({ "content": [{ "type": "text", "text": result.to_string() }] }),
        };
        if let Some(is_error) = is_error {
            result["isError"] = is_error;
        }
    }
    // MCP wants an object here; agents may reject the whole result otherwise.
    if result
        .get("structuredContent")
        .is_some_and(|v| !v.is_object())
        && let Some(structured) = result
            .as_object_mut()
            .and_then(|o| o.remove("structuredContent"))
        && let Some(items) = result["content"].as_array_mut()
        && !items.iter().any(|i| i["type"] == "text")
    {
        items.push(json!({ "type": "text", "text": structured.to_string() }));
    }
    if let Some(structured) = result.get("structuredContent").cloned() {
        let carried = result["content"].as_array().is_some_and(|items| {
            items.iter().any(|i| {
                i["text"]
                    .as_str()
                    .and_then(|t| serde_json::from_str::<Value>(t).ok())
                    .as_ref()
                    == Some(&structured)
            })
        });
        if !carried && let Some(items) = result["content"].as_array_mut() {
            items.push(json!({ "type": "text", "text": structured.to_string() }));
        }
    }
    if let Some(items) = result.get_mut("content").and_then(Value::as_array_mut) {
        for item in items {
            if let Some(Value::String(text)) = item.get_mut("text")
                && text.len() > MAX_TEXT
            {
                let mut end = MAX_TEXT;
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                let total = text.len();
                text.truncate(end);
                text.push_str(&format!("\n[webacp: cut to {end} of {total} bytes]"));
            }
        }
    }
    result
}

fn rpc_error(id: Value, code: i64, message: &str) -> Response {
    axum::Json(rpc::error(id, code, message)).into_response()
}

pub fn random_hex(bytes: usize) -> String {
    let mut raw = vec![0u8; bytes];
    getrandom::fill(&mut raw).expect("OS CSPRNG");
    let mut out = String::with_capacity(bytes * 2);
    for b in raw {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Tool names agents accept everywhere (Kajimi M0): letters, digits and
/// `_`, no `__`, not ending in `_`, at most 48 characters.
pub fn valid_tool_name(name: &str) -> bool {
    (1..=48).contains(&name.len())
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && !name.contains("__")
        && !name.ends_with('_')
}

/// `webacp mcp-stdio <url>`: an MCP stdio server that relays each message
/// to the local HTTP endpoint, for agents that only start stdio servers.
/// Calls run concurrently; replies are written whole, one per line.
/// M0: it asks for plain JSON, so a call through it has no keep-alive or
/// progress (none of the built-in agents needs this bridge: all take HTTP).
pub async fn stdio_bridge(url: String) -> anyhow::Result<()> {
    use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _};

    let rest = url
        .strip_prefix("http://")
        .ok_or_else(|| anyhow::anyhow!("expected an http:// URL"))?;
    let (host, path) = rest
        .split_once('/')
        .map(|(h, p)| (h.to_string(), format!("/{p}")))
        .unwrap_or((rest.into(), "/".into()));
    let stdout = Arc::new(tokio::sync::Mutex::new(tokio::io::stdout()));
    let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        if line.trim().is_empty() {
            continue;
        }
        let (host, path, stdout) = (host.clone(), path.clone(), stdout.clone());
        tokio::spawn(async move {
            match post_json(&host, &path, &line).await {
                Ok(body) if !body.trim().is_empty() => {
                    let mut out = stdout.lock().await;
                    let _ = out.write_all(format!("{}\n", body.trim()).as_bytes()).await;
                    let _ = out.flush().await;
                }
                Ok(_) => {}
                Err(error) => eprintln!("webacp mcp-stdio: {error}"),
            }
        });
    }
    Ok(())
}

/// A minimal HTTP/1.1 POST to our own local endpoint.
async fn post_json(host: &str, path: &str, body: &str) -> anyhow::Result<String> {
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    let mut stream = tokio::net::TcpStream::connect(host).await?;
    let request = format!(
        "POST {path} HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nAccept: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    stream.write_all(request.as_bytes()).await?;
    let mut response = Vec::new();
    stream.read_to_end(&mut response).await?;
    let response = String::from_utf8(response)?;
    let (head, body) = response
        .split_once("\r\n\r\n")
        .ok_or_else(|| anyhow::anyhow!("malformed HTTP response"))?;
    if head
        .to_ascii_lowercase()
        .contains("transfer-encoding: chunked")
    {
        anyhow::bail!("chunked responses are not expected from the local endpoint");
    }
    Ok(body.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tool_names() {
        assert!(valid_tool_name("insert_chart"));
        for bad in ["", "a__b", "a_", "a-b", "a.b", &"x".repeat(49)] {
            assert!(!valid_tool_name(bad), "{bad}");
        }
    }

    #[test]
    fn long_text_is_cut() {
        let result =
            limit_text(json!({ "content": [{ "type": "text", "text": "é".repeat(MAX_TEXT) }] }));
        let text = result["content"][0]["text"].as_str().unwrap();
        assert!(text.len() < MAX_TEXT + 100);
        assert!(text.ends_with("bytes]"));
        let wrapped = limit_text(json!({ "answer": 42 }));
        assert_eq!(wrapped["content"][0]["text"], "{\"answer\":42}");
    }

    #[test]
    fn secrets_are_hex_of_the_asked_length() {
        let a = random_hex(16);
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_ne!(a, random_hex(16));
    }

    #[test]
    fn structured_content_that_is_not_an_object_is_dropped() {
        let result = limit_text(
            json!({ "content": [{ "type": "text", "text": "[1,2]" }], "structuredContent": [1, 2] }),
        );
        assert!(result.get("structuredContent").is_none());
        assert_eq!(result["content"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn structured_content_reaches_the_text() {
        let result = limit_text(json!({ "content": [], "structuredContent": { "rows": 3 } }));
        assert_eq!(result["content"][0]["text"], "{\"rows\":3}");
        // Already carried in the text: not added twice.
        let carried = limit_text(
            json!({ "content": [{ "type": "text", "text": "{\"rows\":3}" }], "structuredContent": { "rows": 3 } }),
        );
        assert_eq!(carried["content"].as_array().unwrap().len(), 1);
        // Only structured content, no `content` at all.
        let bare = limit_text(json!({ "structuredContent": { "ok": true }, "isError": false }));
        assert_eq!(bare["content"][0]["text"], "{\"ok\":true}");
        assert_eq!(bare["isError"], false);
    }

    #[tokio::test]
    async fn the_agent_can_cancel_a_call() {
        let hub = Hub::start().await.unwrap();
        let (_guard, mut calls) = hub.register(3);
        let url = hub.url(3);
        let (host, path) = url
            .strip_prefix("http://")
            .unwrap()
            .split_once('/')
            .unwrap();
        let (host, path) = (host.to_string(), format!("/{path}"));
        let (h, p) = (host.clone(), path.clone());
        let pending = tokio::spawn(async move {
            post_json(
                &h,
                &p,
                r#"{"jsonrpc":"2.0","id":"call-1","method":"tools/call","params":{"name":"slow"}}"#,
            )
            .await
        });
        let call = calls.recv().await.unwrap();
        post_json(&host, &path, r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":"call-1"}}"#)
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), call.cancelled)
            .await
            .expect("in time")
            .expect("cancelled");
        drop(call.reply); // the page never answers
        let answer = pending.await.unwrap().unwrap();
        assert!(answer.contains("isError"), "{answer}");
    }

    #[tokio::test]
    async fn the_page_instructions_reach_initialize() {
        let hub = Hub::start().await.unwrap();
        let (_guard, _calls) = hub.register(6);
        hub.set_instructions(6, Some("Use show_widget for charts.".into()));
        let url = hub.url(6);
        let (host, path) = url
            .strip_prefix("http://")
            .unwrap()
            .split_once('/')
            .unwrap();
        let body = post_json(
            host,
            &format!("/{path}"),
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        )
        .await
        .unwrap();
        assert!(body.contains("Use show_widget for charts."), "{body}");

        // An app folder's rules come first.
        hub.set_workspace(6, Some("Read AGENTS.md first.".into()));
        let body = post_json(
            host,
            &format!("/{path}"),
            r#"{"jsonrpc":"2.0","id":2,"method":"initialize","params":{}}"#,
        )
        .await
        .unwrap();
        let rules = body.find("Read AGENTS.md first.").expect("the rules");
        assert!(rules < body.find("Use show_widget").unwrap(), "{body}");
    }

    #[tokio::test]
    async fn tool_list_changes_are_announced() {
        let hub = Hub::start().await.unwrap();
        let (_guard, _calls) = hub.register(4);
        let mut changes = hub
            .slots
            .lock()
            .unwrap()
            .get(&4)
            .unwrap()
            .changes
            .subscribe();
        hub.set_tools(4, vec![json!({ "name": "a", "inputSchema": {} })]);
        assert!(changes.try_recv().is_ok());
        hub.set_tools(4, vec![json!({ "name": "a", "inputSchema": {} })]);
        assert!(changes.try_recv().is_err(), "no change, no announcement");
    }

    #[tokio::test]
    async fn streamed_calls_keep_alive_then_answer() {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

        let hub = Hub::start().await.unwrap();
        let (_guard, mut calls) = hub.register(9);
        tokio::spawn(async move {
            let call = calls.recv().await.unwrap();
            tokio::time::sleep(Duration::from_millis(2500)).await;
            let _ = call.reply.send(Ok(
                json!({ "content": [{ "type": "text", "text": "late" }] }),
            ));
        });
        let url = hub.url(9);
        let (host, path) = url
            .strip_prefix("http://")
            .unwrap()
            .split_once('/')
            .unwrap();
        let body = r#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"x","_meta":{"progressToken":"p1"}}}"#;
        let mut stream = tokio::net::TcpStream::connect(host).await.unwrap();
        let request = format!(
            "POST /{path} HTTP/1.1\r\nHost: {host}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).await.unwrap();
        assert!(response.contains("text/event-stream"), "{response}");
        assert!(response.contains(": keep-alive"), "{response}");
        let answer = response.find("\"text\":\"late\"").expect("the result");
        assert!(response.find(": keep-alive").unwrap() < answer);
    }

    #[tokio::test]
    async fn endpoint_lists_and_calls_tools() {
        let hub = Hub::start().await.unwrap();
        let (_guard, mut calls) = hub.register(5);
        hub.set_tools(
            5,
            vec![json!({ "name": "echo", "inputSchema": { "type": "object" } })],
        );
        let url = hub.url(5);
        let rest = url.strip_prefix("http://").unwrap();
        let (host, path) = rest.split_once('/').unwrap();
        let path = format!("/{path}");

        let list = post_json(
            host,
            &path,
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#,
        )
        .await
        .unwrap();
        assert!(list.contains("\"echo\""), "{list}");

        tokio::spawn(async move {
            let call = calls.recv().await.unwrap();
            assert_eq!(call.name, "echo");
            let _ = call.reply.send(Ok(
                json!({ "content": [{ "type": "text", "text": call.arguments["say"] }] }),
            ));
        });
        let called = post_json(
            host,
            &path,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{"say":"hi"}}}"#,
        )
        .await
        .unwrap();
        assert!(called.contains("\"text\":\"hi\""), "{called}");

        let wrong = post_json(
            host,
            "/mcp/nope/5",
            r#"{"jsonrpc":"2.0","id":3,"method":"ping"}"#,
        )
        .await
        .unwrap();
        assert!(wrong.is_empty());
    }

    #[tokio::test]
    async fn builtin_read_document_tool_works_and_refuses_outside_scope() {
        let dir = std::env::temp_dir().join(format!("webacp-mcp-doc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let canonical = dir.canonicalize().unwrap();

        let obj1 = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n";
        let obj2 = "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n";
        let obj3 = "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n";
        let stream = "BT\n/F1 12 Tf\n72 720 Td\n(MCP Builtin Reader) Tj\nET";
        let obj4 = format!(
            "4 0 obj\n<< /Length {} >>\nstream\n{stream}\nendstream\nendobj\n",
            stream.len()
        );
        let obj5 = "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n";
        let mut pdf = Vec::from(&b"%PDF-1.4\n"[..]);
        let mut offsets = Vec::new();
        for o in [obj1, obj2, obj3, &obj4, obj5] {
            offsets.push(pdf.len());
            pdf.extend_from_slice(o.as_bytes());
        }
        let xref = pdf.len();
        pdf.extend_from_slice(b"xref\n0 6\n0000000000 65535 f \n");
        for off in offsets {
            pdf.extend_from_slice(format!("{off:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!("trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n").as_bytes(),
        );
        std::fs::write(canonical.join("sample.pdf"), &pdf).unwrap();

        let hub = Hub::start().await.unwrap();
        let (_guard, _calls) = hub.register(12);
        hub.set_doc_scope(
            12,
            DocScope {
                roots: vec![canonical.clone()],
                workspace: Some(canonical.clone()),
                cwd: Some(canonical.clone()),
                home_dir: canonical.join(".webacp-home"),
            },
        );
        let url = hub.url(12);
        let (host, path) = url
            .strip_prefix("http://")
            .unwrap()
            .split_once('/')
            .unwrap();
        let path = format!("/{path}");

        let list = post_json(
            host,
            &path,
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#,
        )
        .await
        .unwrap();
        assert!(list.contains("read_document"), "{list}");

        let ok = post_json(
            host,
            &path,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"read_document","arguments":{"path":"sample.pdf"}}}"#,
        )
        .await
        .unwrap();
        assert!(ok.contains("MCP Builtin Reader"), "{ok}");

        let blocked = post_json(
            host,
            &path,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"read_document","arguments":{"path":"/etc/passwd"}}}"#,
        )
        .await
        .unwrap();
        assert!(blocked.contains("\"isError\":true"), "{blocked}");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
