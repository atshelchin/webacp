//! The webacp relay (`docs/DESIGN.md` §2, §4, §7; `docs/PROTOCOL.md`).
//!
//! - One [`Device`] Durable Object per device, named by the device id. The
//!   device and every browser that uses it hold a WebSocket to it; it routes
//!   frames by channel number and never parses an ACP message. It keeps the
//!   device's pairings (`grant:<browser key>`). WebSocket Hibernation keeps
//!   an idle device (almost) free.
//! - One [`Pairing`] Durable Object per pairing code, for its ten minutes.
//!
//! Signatures are checked in the Worker before a request reaches an object;
//! the objects check pairings and origins.

mod account;
mod pairing;
mod scripts;

use serde::{Deserialize, Serialize};
use webacp_proto::auth;
use webacp_proto::codes::close;
use webacp_proto::{self as proto, ChannelInfo, Control};
use worker::*;

pub use account::Account;
pub use pairing::Pairing;

#[event(fetch)]
async fn fetch(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    let url = req.url()?;
    let path = url.path().to_string();
    if req.method() == Method::Options {
        return cors(Response::empty()?.with_status(204));
    }
    match (req.method(), path.as_str()) {
        (Method::Get, "/") => Response::ok("webacp relay\n"),
        (Method::Get, "/install.sh" | "/install.ps1") => scripts::serve(&url, &env),
        (Method::Get, "/v1/device") => connect_device(req, &env, &url).await,
        (Method::Get, "/v1/connect") => connect_browser(req, &env, &url).await,
        (Method::Get, "/v1/presence") => cors(presence(&env, &url).await?),
        (_, p) if p.starts_with("/v1/pair") || p.starts_with("/v1/invite") => {
            cors(pairing::route(req, &env, &url).await?)
        }
        (Method::Post, "/v1/revoke") => revoke(req, &env).await,
        (Method::Post, "/v1/owner") => account::owner(req, &env).await,
        (Method::Get, "/v1/account") => account::status_for_device(&env, &url).await,
        (Method::Get, "/v1/devices") => cors(account::devices(req, &env).await?),
        (Method::Post, "/v1/account/revoke") => cors(account::revoke(req, &env).await?),
        _ => Response::error("Not found", 404),
    }
}

pub(crate) fn query(url: &Url, name: &str) -> Option<String> {
    url.query_pairs()
        .find(|(k, _)| k == name)
        .map(|(_, v)| v.into_owned())
}

pub(crate) fn now_ms() -> u64 {
    Date::now().as_millis()
}

/// The response with CORS headers, on a fresh header set (a Durable
/// Object's response has immutable headers).
pub(crate) fn cors(response: Response) -> Result<Response> {
    let headers = Headers::new();
    for (name, value) in response.headers() {
        headers.set(&name, &value)?;
    }
    headers.set("Access-Control-Allow-Origin", "*")?;
    headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")?;
    headers.set(
        "Access-Control-Allow-Headers",
        "content-type, authorization",
    )?;
    headers.set("Access-Control-Max-Age", "86400")?;
    Ok(response.with_headers(headers))
}

pub(crate) fn json_error(message: &str, status: u16) -> Result<Response> {
    Ok(Response::from_json(&serde_json::json!({ "error": message }))?.with_status(status))
}

/// The most a JSON request body may be (`docs/PROTOCOL.md` §7). Every
/// request the relay takes is well under a kilobyte (a sub3 token is the
/// longest part); nothing larger is read.
pub(crate) const MAX_BODY: usize = 16 * 1024;

/// The request's JSON body as `T`. `Ok(Err(answer))`: the answer to give
/// instead, 413 past [`MAX_BODY`], 400 with `malformed` if it is not `T`.
pub(crate) async fn json_body<T: serde::de::DeserializeOwned>(
    req: &mut Request,
    malformed: &str,
) -> Result<std::result::Result<T, Response>> {
    let declared = req.headers().get("Content-Length")?;
    let bytes = if declared
        .and_then(|l| l.trim().parse::<u64>().ok())
        .is_some_and(|l| l > MAX_BODY as u64)
    {
        None
    } else {
        match req.stream() {
            Ok(stream) => collect_capped(stream, MAX_BODY).await?,
            Err(_) => Some(Vec::new()), // no body at all
        }
    };
    let Some(bytes) = bytes else {
        return Ok(Err(json_error("The request is too large", 413)?));
    };
    match serde_json::from_slice(&bytes) {
        Ok(body) => Ok(Ok(body)),
        Err(_) => Ok(Err(json_error(malformed, 400)?)),
    }
}

/// A body's chunks, or `None` as soon as they come to more than `max`
/// bytes (the rest is never read).
pub(crate) async fn collect_capped(
    mut chunks: impl futures_util::Stream<Item = Result<Vec<u8>>> + Unpin,
    max: usize,
) -> Result<Option<Vec<u8>>> {
    use futures_util::StreamExt as _;
    let mut out = Vec::new();
    while let Some(chunk) = chunks.next().await {
        if !append_chunk(&mut out, &chunk?, max) {
            return Ok(None);
        }
    }
    Ok(Some(out))
}

/// A transport chunk may itself be much larger than the body limit.
/// Check before growing the accumulator or copying any of that chunk.
fn append_chunk(out: &mut Vec<u8>, chunk: &[u8], max: usize) -> bool {
    if chunk.len() > max.saturating_sub(out.len()) {
        return false;
    }
    out.extend_from_slice(chunk);
    true
}

/// Whom a limit counts against: the client's address as Cloudflare saw it
/// (`CF-Connecting-IP`), an IPv6 address by its /64 (what one subscriber
/// usually has). Without one (a local relay), everyone is one client.
pub(crate) fn client_bucket(ip: Option<&str>) -> String {
    use std::net::IpAddr;
    match ip.and_then(|ip| ip.trim().parse::<IpAddr>().ok()) {
        Some(IpAddr::V4(v4)) => v4.to_string(),
        Some(IpAddr::V6(v6)) => {
            let s = v6.segments();
            format!("{:x}:{:x}:{:x}:{:x}::/64", s[0], s[1], s[2], s[3])
        }
        None => "unknown".into(),
    }
}

/// `count` bytes from the runtime's CSPRNG (`crypto.getRandomValues`).
pub(crate) fn random_bytes<const N: usize>() -> [u8; N] {
    let array = js_sys::Uint8Array::new_with_length(N as u32);
    let crypto = js_sys::Reflect::get(&js_sys::global(), &"crypto".into()).expect("crypto");
    let get = js_sys::Reflect::get(&crypto, &"getRandomValues".into()).expect("getRandomValues");
    js_sys::Function::from(get)
        .call1(&crypto, &array)
        .expect("random values");
    let mut out = [0u8; N];
    array.copy_to(&mut out);
    out
}

pub(crate) fn device_stub(env: &Env, device: &str) -> Result<Stub> {
    env.durable_object("DEVICE")?
        .id_from_name(device)?
        .get_stub()
}

/// An internal request to a Durable Object (never reachable from outside:
/// the Worker forwards only the public paths).
pub(crate) fn internal(path: &str, body: &impl Serialize) -> Result<Request> {
    let mut init = RequestInit::new();
    init.with_method(Method::Post)
        .with_body(Some(serde_json::to_string(body)?.into()));
    Request::new_with_init(&format!("https://internal{path}"), &init)
}

/// `GET /v1/device?id&pub&ts&sig`: the device, signed with its key.
async fn connect_device(req: Request, env: &Env, url: &Url) -> Result<Response> {
    let (Some(id), Some(public), Some(ts), Some(sig)) = (
        query(url, "id"),
        query(url, "pub"),
        query(url, "ts"),
        query(url, "sig"),
    ) else {
        return Response::error("id, pub, ts and sig are required", 400);
    };
    let ts: u64 = ts.parse().unwrap_or(0);
    if !auth::fresh(ts, now_ms()) {
        return Response::error("The timestamp is too far from the relay's clock", 401);
    }
    if !auth::verify_device(&id, &public, &auth::device_connect_text(&id, ts), &sig) {
        return Response::error("Bad device signature", 401);
    }
    device_stub(env, &id)?.fetch_with_request(req).await
}

/// `GET /v1/connect?device&key&ts&sig`: a browser, signed with its key. The
/// device's object then checks the pairing and the origin.
async fn connect_browser(req: Request, env: &Env, url: &Url) -> Result<Response> {
    if !req
        .headers()
        .get("Upgrade")?
        .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
    {
        return Response::error("Expected a WebSocket upgrade", 426);
    }
    let (Some(device), Some(key), Some(ts), Some(sig)) = (
        query(url, "device"),
        query(url, "key"),
        query(url, "ts"),
        query(url, "sig"),
    ) else {
        return refuse_socket(close::BAD_REQUEST, "device, key, ts and sig are required");
    };
    if !proto::valid_device_id(&device) || !auth::valid_key(&key) {
        return refuse_socket(close::BAD_REQUEST, "Malformed device id or key");
    }
    let ts: u64 = ts.parse().unwrap_or(0);
    if !auth::fresh(ts, now_ms()) {
        return refuse_socket(
            close::CLOCK_SKEW,
            "The timestamp is too far from the relay's clock: check this computer's clock",
        );
    }
    if !auth::verify(&key, &auth::browser_connect_text(&device, ts), &sig) {
        return refuse_socket(close::BAD_REQUEST, "Bad signature");
    }
    // Only the Worker says which account a page signed in as: whatever the
    // page sent under these names is dropped.
    let req = req.clone_mut()?;
    let headers = req.headers();
    headers.delete(OWNER_HEADER)?;
    headers.delete(ISSUED_HEADER)?;
    if let Some(token) = query(url, "token") {
        let Some(token) = account::verify_token(env, &token).await else {
            return refuse_socket(
                close::BAD_REQUEST,
                "The sub3 sign-in is not valid or has expired: sign in again",
            );
        };
        if headers.get("Origin")?.as_deref() != Some(token.audience.as_str()) {
            return refuse_socket(
                close::BAD_REQUEST,
                "The sub3 sign-in belongs to another website",
            );
        }
        headers.set(OWNER_HEADER, &token.owner)?;
        headers.set(ISSUED_HEADER, &token.issued.to_string())?;
    }
    device_stub(env, &device)?.fetch_with_request(req).await
}

const OWNER_HEADER: &str = "x-webacp-owner";
const ISSUED_HEADER: &str = "x-webacp-issued";

/// `GET /v1/presence?device&key&ts&sig` (signed like a connection): whether
/// the device is online, for a page paired with it. Lets a page list its
/// devices without opening a channel to each.
async fn presence(env: &Env, url: &Url) -> Result<Response> {
    let (Some(device), Some(key), Some(ts), Some(sig)) = (
        query(url, "device"),
        query(url, "key"),
        query(url, "ts"),
        query(url, "sig"),
    ) else {
        return json_error("device, key, ts and sig are required", 400);
    };
    // As for a connection: a key that is not one is never looked up.
    if !proto::valid_device_id(&device) || !auth::valid_key(&key) {
        return json_error("Malformed device id or key", 400);
    }
    let ts: u64 = ts.parse().unwrap_or(0);
    if !auth::fresh(ts, now_ms())
        || !auth::verify(&key, &auth::browser_connect_text(&device, ts), &sig)
    {
        return json_error("Bad or stale signature", 401);
    }
    device_stub(env, &device)?
        .fetch_with_request(internal(
            "/internal/presence",
            &serde_json::json!({ "key": key }),
        )?)
        .await
}

/// Accept a WebSocket only to close it with a reason a page can read
/// (an HTTP error before the upgrade reaches the page as a bare 1006).
pub(crate) fn refuse_socket(code: u16, reason: &str) -> Result<Response> {
    let pair = WebSocketPair::new()?;
    pair.server.accept()?;
    // The whole reason in the notification (a payment link is longer than a
    // close frame holds); only the close frame's copy is cut.
    pair.server
        .send_with_str(proto::closed_notification(code, reason))?;
    pair.server.close(Some(code), Some(truncate(reason, 120)))?;
    Response::from_websocket(pair.client)
}

#[derive(Deserialize)]
struct RevokeRequest {
    device: String,
    #[serde(rename = "pub")]
    public: String,
    key: String,
    ts: u64,
    sig: String,
}

/// `POST /v1/revoke`: the device ends a pairing.
async fn revoke(mut req: Request, env: &Env) -> Result<Response> {
    let body: RevokeRequest = match json_body(&mut req, "Malformed request").await? {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    if !auth::fresh(body.ts, now_ms()) {
        return json_error("The timestamp is too far from the relay's clock", 401);
    }
    let text = auth::revoke_text(&body.device, &body.key, body.ts);
    if !auth::verify_device(&body.device, &body.public, &text, &body.sig) {
        return json_error("Bad device signature", 401);
    }
    device_stub(env, &body.device)?
        .fetch_with_request(internal(
            "/internal/revoke",
            &serde_json::json!({ "key": body.key }),
        )?)
        .await
}

/// A pairing as the relay keeps it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub(crate) struct Grant {
    pub key: String,
    /// None: a program (an app's server), which connects without an Origin.
    pub origin: Option<String>,
    pub name: String,
    pub created: u64,
}

/// What each accepted socket is, kept across hibernation.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "role", rename_all = "snake_case")]
enum Peer {
    Device,
    Browser(ChannelInfo),
}

const DEVICE_TAG: &str = "device";
const BROWSER_TAG: &str = "browser";

fn channel_tag(channel: u32) -> String {
    format!("ch:{channel}")
}

fn key_tag(key: &str) -> String {
    format!("key:{key}")
}

/// Closed sockets can remain tagged until their close event runs. Never pick
/// one for a send: a replaced device socket may otherwise hide the live one.
fn open_websockets(state: &State, tag: &str) -> Vec<WebSocket> {
    only_open(state.get_websockets_with_tag(tag), |ws| {
        ws.as_ref().ready_state()
    })
}

fn only_open<T>(mut tagged: Vec<T>, ready_state: impl Fn(&T) -> u16) -> Vec<T> {
    tagged.retain(|ws| ready_state(ws) == web_sys::WebSocket::OPEN);
    tagged
}

#[durable_object]
pub struct Device {
    state: State,
    env: Env,
}

impl DurableObject for Device {
    fn new(state: State, env: Env) -> Self {
        Self { state, env }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        match req.path().as_str() {
            "/internal/owner" => {
                // {owner}: set ("" signs out); {read}: only answer. Either
                // way the answer names the owner before.
                let body: serde_json::Value = req.json().await?;
                let previous: Option<String> = self.state.storage().get("owner").await?;
                if body["read"] != true {
                    match body["owner"].as_str().filter(|o| !o.is_empty()) {
                        Some(owner) => self.state.storage().put("owner", owner).await?,
                        None => {
                            self.state.storage().delete("owner").await?;
                        }
                    }
                    if previous.as_deref() != body["owner"].as_str() {
                        // Pages signed in as the old owner have no business here now.
                        self.kick(None, true);
                    }
                }
                Response::from_json(
                    &serde_json::json!({ "previous": previous, "first": self.first_seen().await? }),
                )
            }
            "/internal/online" => {
                Response::from_json(&serde_json::json!({ "online": self.device(None).is_some() }))
            }
            "/internal/kick" => {
                let body: serde_json::Value = req.json().await?;
                self.kick(body["key"].as_str(), body["accounts"] == true);
                Response::ok("")
            }
            "/internal/grant" => {
                let grant: Grant = req.json().await?;
                self.state
                    .storage()
                    .put(&format!("grant:{}", grant.key), &grant)
                    .await?;
                Response::ok("")
            }
            "/internal/presence" => {
                let body: serde_json::Value = req.json().await?;
                let key = body["key"].as_str().unwrap_or_default();
                let grant: Option<Grant> =
                    self.state.storage().get(&format!("grant:{key}")).await?;
                if grant.is_none() {
                    return json_error("Not paired with this device", 403);
                }
                Response::from_json(&serde_json::json!({ "online": self.device(None).is_some() }))
            }
            "/internal/revoke" => {
                let body: serde_json::Value = req.json().await?;
                let key = body["key"].as_str().unwrap_or_default().to_string();
                let existed = self.state.storage().delete(&format!("grant:{key}")).await?;
                for ws in open_websockets(&self.state, &key_tag(&key)) {
                    close_browser(&ws, close::NOT_PAIRED, "The device revoked this pairing");
                }
                Response::from_json(&serde_json::json!({ "revoked": existed }))
            }
            path => {
                if !req
                    .headers()
                    .get("Upgrade")?
                    .is_some_and(|value| value.eq_ignore_ascii_case("websocket"))
                {
                    return Response::error("Expected a WebSocket upgrade", 426);
                }
                if path == "/v1/device" {
                    self.first_seen().await?;
                    let pair = WebSocketPair::new()?;
                    self.accept_device(&pair.server)?;
                    return Response::from_websocket(pair.client);
                }
                self.connect_browser(&req).await
            }
        }
    }

    async fn websocket_message(
        &self,
        ws: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        let WebSocketIncomingMessage::String(text) = message else {
            return Ok(());
        };
        match ws.deserialize_attachment::<Peer>()? {
            Some(Peer::Device) => self.on_device_frame(&text),
            Some(Peer::Browser(info)) => {
                if text.len() > proto::MAX_PAYLOAD {
                    close_browser(&ws, 1009, "Message exceeds the relay's size limit");
                    return Ok(());
                }
                match self.device(None) {
                    Some(device) => {
                        let _ = device.send_with_str(proto::encode(info.channel, &text));
                    }
                    None => {
                        let _ = ws.send_with_str(proto::status_notification(false));
                    }
                }
                Ok(())
            }
            None => Ok(()),
        }
    }

    async fn websocket_close(
        &self,
        ws: WebSocket,
        _code: usize,
        _reason: String,
        _was_clean: bool,
    ) -> Result<()> {
        self.gone(&ws);
        Ok(())
    }

    async fn websocket_error(&self, ws: WebSocket, _error: Error) -> Result<()> {
        self.gone(&ws);
        Ok(())
    }
}

impl Device {
    /// The device's socket, other than `except` (a socket that is closing
    /// is still listed while its close handler runs).
    fn device(&self, except: Option<&WebSocket>) -> Option<WebSocket> {
        open_websockets(&self.state, DEVICE_TAG)
            .into_iter()
            .find(|ws| Some(ws) != except)
    }

    fn browsers(&self) -> Vec<(WebSocket, ChannelInfo)> {
        open_websockets(&self.state, BROWSER_TAG)
            .into_iter()
            .filter_map(|ws| match ws.deserialize_attachment::<Peer>() {
                Ok(Some(Peer::Browser(info))) => Some((ws, info)),
                _ => None,
            })
            .collect()
    }

    /// When this device first came to the relay (Unix ms): its free week
    /// counts from then. Devices from before this was kept start now.
    async fn first_seen(&self) -> Result<u64> {
        let storage = self.state.storage();
        if let Some(first) = storage.get::<u64>("first").await? {
            return Ok(first);
        }
        let now = now_ms();
        storage.put("first", now).await?;
        Ok(now)
    }

    fn accept_device(&self, server: &WebSocket) -> Result<()> {
        // A device that reconnects replaces its old socket.
        for old in open_websockets(&self.state, DEVICE_TAG) {
            let _ = old.serialize_attachment(Option::<Peer>::None);
            let _ = old.close(Some(close::REPLACED), Some("replaced by a new connection"));
        }
        self.state.accept_websocket_with_tags(server, &[DEVICE_TAG]);
        server.serialize_attachment(Peer::Device)?;
        let browsers = self.browsers();
        let channels = browsers.iter().map(|(_, info)| info.clone()).collect();
        server.send_with_str(Control::Sync { channels }.frame())?;
        for (browser, _) in browsers {
            let _ = browser.send_with_str(proto::status_notification(true));
        }
        Ok(())
    }

    /// A browser whose signature the Worker checked: it must be paired with
    /// this device, from the same origin.
    async fn connect_browser(&self, req: &Request) -> Result<Response> {
        let url = req.url()?;
        let key = query(&url, "key").unwrap_or_default();
        let origin = req.headers().get("Origin")?;
        let owner: Option<String> = self.state.storage().get("owner").await?;
        let signed_in = req.headers().get(OWNER_HEADER)?;
        let grant: Option<Grant> = self.state.storage().get(&format!("grant:{key}")).await?;
        let account = match (&grant, &signed_in) {
            // A pairing comes first, as before accounts existed.
            (Some(grant), _) => {
                if origin != grant.origin {
                    return refuse_socket(
                        close::NOT_PAIRED,
                        "The pairing belongs to another website",
                    );
                }
                None
            }
            (None, Some(signed_in)) => {
                if owner.as_deref() != Some(signed_in.as_str()) {
                    return refuse_socket(
                        close::NOT_PAIRED,
                        "This computer belongs to another account",
                    );
                }
                Some(signed_in.clone())
            }
            (None, None) => {
                return refuse_socket(
                    close::NOT_PAIRED,
                    "This browser is not paired with the device",
                );
            }
        };
        // A device with an owner serves pages while the account may: its
        // free week, or a membership. Revoked keys stop here too. One with
        // none has a free week of its own on a relay that sells membership;
        // then it needs an owner who is a member.
        if owner.is_none()
            && let Some(product) = account::product(&self.env)
            && now_ms() >= self.first_seen().await? + account::trial_ms(&self.env)
        {
            return refuse_socket(
                close::UPGRADE_REQUIRED,
                &format!(
                    "upgrade_required: sign_in: this computer's free week has ended; run `webacp login` on it and become a member at {}",
                    account::checkout_url(&self.env, &product, None)
                ),
            );
        }
        if let Some(owner) = &owner {
            let issued = req
                .headers()
                .get(ISSUED_HEADER)?
                .and_then(|s| s.parse().ok());
            let checked_key = account.as_ref().map(|_| key.as_str());
            let admission = account::admit(&self.env, owner, checked_key, issued).await?;
            if !admission.ok {
                return refuse_socket(admission.code, &admission.reason);
            }
        }

        const MAX_BROWSERS_PER_DEVICE: usize = 128;
        if open_websockets(&self.state, BROWSER_TAG).len() >= MAX_BROWSERS_PER_DEVICE {
            return refuse_socket(
                close::BAD_REQUEST,
                "Too many open connections to this device",
            );
        }

        let pair = WebSocketPair::new()?;
        let server = &pair.server;
        let channel = self.free_channel();
        let info = ChannelInfo {
            channel,
            origin,
            key: Some(key.clone()),
            account,
        };
        self.state.accept_websocket_with_tags(
            server,
            &[BROWSER_TAG, &channel_tag(channel), &key_tag(&key)],
        );
        server.serialize_attachment(Peer::Browser(info.clone()))?;
        let device = self.device(None);
        let online = if let Some(device) = &device {
            device.send_with_str(Control::Open(info).frame()).is_ok()
        } else {
            false
        };
        let _ = server.send_with_str(proto::status_notification(online));
        Response::from_websocket(pair.client)
    }

    /// Disconnect the pages using `key`, and with `accounts` every page that
    /// came in as an account (they reconnect, and are checked again).
    fn kick(&self, key: Option<&str>, accounts: bool) {
        for (ws, info) in self.browsers() {
            let hit = key.is_some_and(|k| info.key.as_deref() == Some(k))
                || (accounts && info.account.is_some());
            if hit {
                close_browser(
                    &ws,
                    close::NOT_PAIRED,
                    "This browser's permission was revoked or its account changed",
                );
            }
        }
    }

    /// A random channel number not in use (never [`proto::CONTROL`]).
    fn free_channel(&self) -> u32 {
        loop {
            let channel = u32::from_le_bytes(random_bytes::<4>());
            if channel != proto::CONTROL
                && open_websockets(&self.state, &channel_tag(channel)).is_empty()
            {
                return channel;
            }
        }
    }

    fn on_device_frame(&self, frame: &str) -> Result<()> {
        let Some((channel, payload)) = proto::decode(frame) else {
            return Ok(());
        };
        if channel == proto::CONTROL {
            if let Ok(Control::Close { channel, reason }) = serde_json::from_str(payload) {
                for browser in open_websockets(&self.state, &channel_tag(channel)) {
                    let reason = reason.as_deref().unwrap_or("closed by the device");
                    close_browser(&browser, close::CLOSED_BY_DEVICE, reason);
                }
            }
            return Ok(());
        }
        // A channel whose browser is gone: drop the frame.
        for browser in open_websockets(&self.state, &channel_tag(channel)) {
            let _ = browser.send_with_str(payload);
        }
        Ok(())
    }

    fn gone(&self, ws: &WebSocket) {
        let peer = ws.deserialize_attachment::<Peer>().ok().flatten();
        // Answer the peer's close; a socket this side already closed must
        // not be closed again.
        if ws.as_ref().ready_state() == web_sys::WebSocket::OPEN {
            let _ = ws.close(Some(1000), Some("bye"));
        }
        match peer {
            Some(Peer::Device) => {
                if self.device(Some(ws)).is_none() {
                    for (browser, _) in self.browsers() {
                        let _ = browser.send_with_str(proto::status_notification(false));
                    }
                }
            }
            Some(Peer::Browser(info)) => {
                if let Some(device) = self.device(None) {
                    let close = Control::Close {
                        channel: info.channel,
                        reason: None,
                    };
                    let _ = device.send_with_str(close.frame());
                }
            }
            None => {}
        }
    }
}

/// Close a browser's socket, saying why first (see
/// [`proto::closed_notification`]).
fn close_browser(ws: &WebSocket, code: u16, reason: &str) {
    let _ = ws.send_with_str(proto::closed_notification(code, reason));
    let _ = ws.close(Some(code), Some(truncate(reason, 120)));
}

/// A close reason must fit in a control frame (123 bytes).
pub(crate) fn truncate(text: &str, max: usize) -> &str {
    let mut end = text.len().min(max);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn a_closing_socket_cannot_hide_its_replacement() {
        use web_sys::WebSocket as Ws;
        let tagged = vec![
            ("old", Ws::CLOSING),
            ("gone", Ws::CLOSED),
            ("pending", Ws::CONNECTING),
            ("new", Ws::OPEN),
            ("peer", Ws::OPEN),
        ];
        assert_eq!(
            only_open(tagged, |ws| ws.1),
            [("new", Ws::OPEN), ("peer", Ws::OPEN)]
        );
    }

    /// A future that is ready at once, run to its end.
    fn now<T>(future: impl std::future::Future<Output = T>) -> T {
        let mut future = std::pin::pin!(future);
        let mut context = std::task::Context::from_waker(std::task::Waker::noop());
        match future.as_mut().poll(&mut context) {
            std::task::Poll::Ready(value) => value,
            std::task::Poll::Pending => panic!("not ready"),
        }
    }

    #[test]
    fn bodies_are_read_up_to_the_limit() {
        let kib = |n: usize| futures_util::stream::iter((0..n).map(|_| Ok(vec![b'x'; 1024])));
        let whole = now(collect_capped(kib(16), MAX_BODY)).unwrap();
        assert_eq!(whole.map(|b| b.len()), Some(MAX_BODY));
        assert!(now(collect_capped(kib(17), MAX_BODY)).unwrap().is_none());
        // Past the limit, the rest is never read.
        let read = Cell::new(0);
        let endless = futures_util::stream::iter((0..100_000).map(|_| {
            read.set(read.get() + 1);
            Ok(vec![0u8; 1024])
        }));
        assert!(now(collect_capped(endless, MAX_BODY)).unwrap().is_none());
        assert_eq!(read.get(), 17);
    }

    #[test]
    fn oversized_chunks_never_grow_the_body_buffer() {
        let mut body = Vec::new();
        assert!(!append_chunk(&mut body, &vec![0; MAX_BODY + 1], MAX_BODY));
        assert_eq!(body.capacity(), 0);
        assert!(append_chunk(&mut body, b"abc", 4));
        assert!(!append_chunk(&mut body, b"de", 4));
        assert_eq!(body, b"abc");
        assert!(append_chunk(&mut body, b"d", 4));
        assert_eq!(body, b"abcd");
    }

    #[test]
    fn limits_count_per_address_and_ipv6_per_64() {
        assert_eq!(client_bucket(Some("203.0.113.9")), "203.0.113.9");
        let a = client_bucket(Some("2001:db8:1:2:aaaa::1"));
        assert_eq!(a, client_bucket(Some("2001:db8:1:2:bbbb:cccc:dddd:2")));
        assert_ne!(a, client_bucket(Some("2001:db8:1:3::1")));
        assert_eq!(client_bucket(None), "unknown");
        assert_eq!(client_bucket(Some("not an address")), "unknown");
    }
}
