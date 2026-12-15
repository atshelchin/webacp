//! Pairing a browser with a device (`docs/PROTOCOL.md` §3).
//!
//! 1. The page `POST /v1/pair {key, name}`; the relay notes the `Origin`
//!    and answers a code, valid for ten minutes. A request without an
//!    `Origin` comes from a program (an app's server): it must give a
//!    `name`, and the device says plainly that it is not a web page.
//! 2. On the device, `webacp pair <code>` reads `GET /v1/pair/info`, shows
//!    the origin and asks the person, then `POST /v1/pair/approve`, signed
//!    with the device key. The relay stores the pairing in the device's
//!    object.
//! 3. The page polls `GET /v1/pair/status?code&key` until it is approved
//!    (and learns the device id) or rejected.
//!
//! Each code is its own Durable Object; an alarm deletes it.
//!
//! The other way round, for a device that is already set up (`webacp
//! link`): the device creates an invitation (`POST /v1/invite`, signed) and
//! shows it as a QR code / link to the page; the page sends its
//! `POST /v1/pair` with that `invite`; the device, polling
//! `GET /v1/invite/status`, gets the pairing code and approves it as above.
//! An invitation is good for one pairing, for ten minutes.
//!
//! One address makes at most [`MAX_PER_ADDRESS`] codes and invitations in
//! ten minutes (an object `limit:<address>` counts them).

use serde::{Deserialize, Serialize};
use webacp_proto::auth::{self, code};
use worker::*;

use crate::{
    Grant, client_bucket, device_stub, internal, json_body, json_error, now_ms, query, random_bytes,
};

const LIFETIME_MS: u64 = 10 * 60 * 1000;
/// Pairing codes and invitations one address may make in ten minutes (each
/// is kept until it ends): far more than people pairing ever need, few
/// enough that nobody fills the relay's storage with them.
const MAX_PER_ADDRESS: usize = 60;
/// How long an answered pairing stays readable for the page's last poll.
const ANSWERED_MS: u64 = 2 * 60 * 1000;
const MAX_NAME: usize = 80;

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Record {
    /// None: a program, not a web page.
    origin: Option<String>,
    name: String,
    key: String,
    expires: u64,
    #[serde(default)]
    device: Option<String>,
    /// The device's public key and name, for the page once approved.
    #[serde(default)]
    device_pub: Option<String>,
    #[serde(default)]
    device_name: Option<String>,
    #[serde(default)]
    rejected: bool,
}

#[derive(Deserialize)]
struct CreateRequest {
    key: String,
    #[serde(default)]
    name: String,
    /// An invitation from `webacp link` (a scanned QR code).
    #[serde(default)]
    invite: Option<String>,
}

#[derive(Deserialize)]
struct InviteRequest {
    device: String,
    #[serde(rename = "pub")]
    public: String,
    ts: u64,
    sig: String,
}

/// An invitation id: 16 random bytes, base64url.
fn valid_invite(id: &str) -> bool {
    id.len() == 22
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[derive(Deserialize)]
struct ApproveRequest {
    code: String,
    device: String,
    #[serde(rename = "pub")]
    public: String,
    #[serde(default)]
    name: String,
    ts: u64,
    sig: String,
}

#[derive(Deserialize)]
struct RejectRequest {
    code: String,
}

fn stub(env: &Env, code: &str) -> Result<Stub> {
    env.durable_object("PAIRING")?
        .id_from_name(code)?
        .get_stub()
}

/// Count one pairing code or invitation against the request's address
/// (its own object, `limit:<address>`); the answer to give instead when
/// that address has made [`MAX_PER_ADDRESS`] in the last ten minutes.
async fn count_for_address(req: &Request, env: &Env) -> Result<Option<Response>> {
    let address = client_bucket(req.headers().get("CF-Connecting-IP")?.as_deref());
    let counted = stub(env, &format!("limit:{address}"))?
        .fetch_with_request(internal("/limit", &())?)
        .await?;
    if counted.status_code() == 200 {
        return Ok(None);
    }
    Ok(Some(json_error(
        "Too many pairing codes from this address: wait a few minutes",
        429,
    )?))
}

pub async fn route(mut req: Request, env: &Env, url: &Url) -> Result<Response> {
    match (req.method(), url.path()) {
        (Method::Post, "/v1/pair") => {
            let origin = req.headers().get("Origin")?;
            let body: CreateRequest =
                match json_body(&mut req, "Expected {\"key\": …, \"name\": …}").await? {
                    Ok(body) => body,
                    Err(refused) => return Ok(refused),
                };
            if !auth::valid_key(&body.key) {
                return json_error("`key` must be a 32-byte Ed25519 public key, base64url", 400);
            }
            let name: String = body
                .name
                .trim()
                .chars()
                .filter(|c| !c.is_control())
                .take(MAX_NAME)
                .collect();
            if origin.is_none() && name.is_empty() {
                return json_error("A program (no Origin header) must give its `name`", 400);
            }
            let invite = match body.invite.as_deref() {
                None => None,
                Some(id) if valid_invite(id) => Some(stub(env, &format!("invite:{id}"))?),
                Some(_) => return json_error("Malformed invitation", 400),
            };
            if let Some(invite) = &invite {
                let open = invite
                    .fetch_with_request(internal("/invite/status", &())?)
                    .await?;
                if open.status_code() != 200 {
                    return json_error(
                        "This QR code has expired or was already used: show a new one with `webacp link`",
                        404,
                    );
                }
            }
            if let Some(refused) = count_for_address(&req, env).await? {
                return Ok(refused);
            }
            // A fresh code; on the rare collision with a live one, another.
            for _ in 0..5 {
                let code = code::from_random(random_bytes::<5>());
                let record = Record {
                    origin: origin.clone(),
                    name: name.clone(),
                    key: body.key.clone(),
                    expires: now_ms() + LIFETIME_MS,
                    device: None,
                    device_pub: None,
                    device_name: None,
                    rejected: false,
                };
                let response = stub(env, &code)?
                    .fetch_with_request(internal("/create", &record)?)
                    .await?;
                if response.status_code() == 200 {
                    if let Some(invite) = &invite {
                        let attached = invite
                            .fetch_with_request(internal(
                                "/invite/attach",
                                &serde_json::json!({ "code": code }),
                            )?)
                            .await?;
                        if attached.status_code() != 200 {
                            return json_error(
                                "This QR code was just used by another browser",
                                409,
                            );
                        }
                    }
                    return Response::from_json(&serde_json::json!({
                        "code": code::display(&code),
                        "expires": record.expires,
                    }));
                }
            }
            json_error("Could not allocate a pairing code; try again", 503)
        }
        (Method::Get, "/v1/pair/status") => {
            let (Some(code), Some(key)) = (
                query(url, "code").and_then(|c| code::normalize(&c)),
                query(url, "key"),
            ) else {
                return json_error("code and key are required", 400);
            };
            stub(env, &code)?
                .fetch_with_request(internal("/status", &serde_json::json!({ "key": key }))?)
                .await
        }
        (Method::Get, "/v1/pair/info") => {
            let Some(code) = query(url, "code").and_then(|c| code::normalize(&c)) else {
                return json_error("A pairing code (8 characters) is required", 400);
            };
            stub(env, &code)?
                .fetch_with_request(internal("/info", &())?)
                .await
        }
        (Method::Post, "/v1/pair/approve") => {
            let body: ApproveRequest = match json_body(&mut req, "Malformed request").await? {
                Ok(body) => body,
                Err(refused) => return Ok(refused),
            };
            let Some(code) = code::normalize(&body.code) else {
                return json_error("Malformed pairing code", 400);
            };
            if !auth::fresh(body.ts, now_ms()) {
                return json_error(
                    "The timestamp is too far from the relay's clock: check this computer's clock",
                    401,
                );
            }
            if !auth::verify_device(
                &body.device,
                &body.public,
                &auth::approve_text(&code, &body.device, body.ts),
                &body.sig,
            ) {
                return json_error("Bad device signature", 401);
            }
            let device_name: String = body
                .name
                .trim()
                .chars()
                .filter(|c| !c.is_control())
                .take(MAX_NAME)
                .collect();
            stub(env, &code)?
                .fetch_with_request(internal(
                    "/approve",
                    &serde_json::json!({ "device": body.device, "pub": body.public, "name": device_name }),
                )?)
                .await
        }
        (Method::Post, "/v1/pair/reject") => {
            let body: RejectRequest = match json_body(&mut req, "Malformed request").await? {
                Ok(body) => body,
                Err(refused) => return Ok(refused),
            };
            let Some(code) = code::normalize(&body.code) else {
                return json_error("Malformed request", 400);
            };
            stub(env, &code)?
                .fetch_with_request(internal("/reject", &())?)
                .await
        }
        (Method::Post, "/v1/invite") => {
            let body: InviteRequest = match json_body(&mut req, "Malformed request").await? {
                Ok(body) => body,
                Err(refused) => return Ok(refused),
            };
            if !auth::fresh(body.ts, now_ms()) {
                return json_error(
                    "The timestamp is too far from the relay's clock: check this computer's clock",
                    401,
                );
            }
            if !auth::verify_device(
                &body.device,
                &body.public,
                &auth::invite_text(&body.device, body.ts),
                &body.sig,
            ) {
                return json_error("Bad device signature", 401);
            }
            // Anyone can make a device key: an invitation counts like a code.
            if let Some(refused) = count_for_address(&req, env).await? {
                return Ok(refused);
            }
            let id = auth::b64(&random_bytes::<16>());
            let expires = now_ms() + LIFETIME_MS;
            stub(env, &format!("invite:{id}"))?
                .fetch_with_request(internal(
                    "/invite/create",
                    &serde_json::json!({ "device": body.device, "expires": expires }),
                )?)
                .await?;
            Response::from_json(&serde_json::json!({ "id": id, "expires": expires }))
        }
        (Method::Get, "/v1/invite/status") => {
            let Some(id) = query(url, "id").filter(|id| valid_invite(id)) else {
                return json_error("An invitation id is required", 400);
            };
            stub(env, &format!("invite:{id}"))?
                .fetch_with_request(internal("/invite/status", &())?)
                .await
        }
        _ => json_error("Not found", 404),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Invite {
    device: String,
    expires: u64,
    #[serde(default)]
    code: Option<String>,
}

#[durable_object]
pub struct Pairing {
    state: State,
    env: Env,
}

impl Pairing {
    async fn record(&self) -> Result<Option<Record>> {
        let record: Option<Record> = self.state.storage().get("record").await?;
        Ok(record.filter(|r| r.expires > now_ms()))
    }
}

impl DurableObject for Pairing {
    fn new(state: State, env: Env) -> Self {
        Self { state, env }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        let gone = || json_error("Unknown or expired pairing code", 404);
        match req.path().as_str() {
            "/create" => {
                if self.record().await?.is_some() {
                    return json_error("in use", 409);
                }
                let record: Record = req.json().await?;
                self.state.storage().put("record", &record).await?;
                self.state.storage().set_alarm(LIFETIME_MS as i64).await?;
                Response::ok("")
            }
            "/status" => {
                let body: serde_json::Value = req.json().await?;
                let Some(record) = self.record().await? else {
                    return gone();
                };
                if body["key"].as_str() != Some(record.key.as_str()) {
                    return gone();
                }
                let status = match (&record.device, record.rejected) {
                    (Some(device), _) => serde_json::json!({
                        "status": "approved", "device": device,
                        "devicePub": record.device_pub, "deviceName": record.device_name,
                    }),
                    (None, true) => serde_json::json!({ "status": "rejected" }),
                    (None, false) => {
                        serde_json::json!({ "status": "pending", "expires": record.expires })
                    }
                };
                Response::from_json(&status)
            }
            "/info" => {
                let Some(record) = self.record().await? else {
                    return gone();
                };
                if record.device.is_some() || record.rejected {
                    return json_error("This pairing code was already used", 410);
                }
                Response::from_json(&serde_json::json!({
                    "origin": record.origin, "name": record.name, "expires": record.expires,
                    "kind": if record.origin.is_some() { "web" } else { "program" },
                }))
            }
            "/approve" => {
                let body: serde_json::Value = req.json().await?;
                let device = body["device"].as_str().unwrap_or_default().to_string();
                let Some(mut record) = self.record().await? else {
                    return gone();
                };
                if record.device.is_some() || record.rejected {
                    return json_error("This pairing code was already used", 410);
                }
                let grant = Grant {
                    key: record.key.clone(),
                    origin: record.origin.clone(),
                    name: record.name.clone(),
                    created: now_ms(),
                };
                let stored = device_stub(&self.env, &device)?
                    .fetch_with_request(internal("/internal/grant", &grant)?)
                    .await?;
                if stored.status_code() != 200 {
                    return json_error("Could not store the pairing", 500);
                }
                record.device = Some(device);
                record.device_pub = body["pub"].as_str().map(str::to_owned);
                record.device_name = body["name"]
                    .as_str()
                    .filter(|n| !n.is_empty())
                    .map(str::to_owned);
                record.expires = now_ms() + ANSWERED_MS;
                self.state.storage().put("record", &record).await?;
                self.state.storage().set_alarm(ANSWERED_MS as i64).await?;
                Response::from_json(&grant)
            }
            "/limit" => {
                // What one address made in the last ten minutes; deleted
                // by the alarm ten minutes after its last one.
                let now = now_ms();
                let mut made: Vec<u64> =
                    self.state.storage().get("made").await?.unwrap_or_default();
                made.retain(|t| now.saturating_sub(*t) < LIFETIME_MS);
                if made.len() >= MAX_PER_ADDRESS {
                    return json_error("too many", 429);
                }
                made.push(now);
                self.state.storage().put("made", &made).await?;
                self.state.storage().set_alarm(LIFETIME_MS as i64).await?;
                Response::ok("")
            }
            "/invite/create" => {
                let invite: Invite = req.json().await?;
                self.state.storage().put("invite", &invite).await?;
                self.state.storage().set_alarm(LIFETIME_MS as i64).await?;
                Response::ok("")
            }
            "/invite/status" => {
                let invite: Option<Invite> = self.state.storage().get("invite").await?;
                match invite.filter(|i| i.expires > now_ms()) {
                    Some(invite) => Response::from_json(&serde_json::json!({
                        "code": invite.code.as_deref().map(code::display), "expires": invite.expires,
                    })),
                    None => json_error("Unknown or expired invitation", 404),
                }
            }
            "/invite/attach" => {
                let body: serde_json::Value = req.json().await?;
                let invite: Option<Invite> = self.state.storage().get("invite").await?;
                let Some(mut invite) = invite.filter(|i| i.expires > now_ms() && i.code.is_none())
                else {
                    return json_error("Unknown, expired or used invitation", 409);
                };
                invite.code = body["code"].as_str().map(str::to_owned);
                self.state.storage().put("invite", &invite).await?;
                Response::ok("")
            }
            "/reject" => {
                let Some(mut record) = self.record().await? else {
                    return gone();
                };
                if record.device.is_none() {
                    record.rejected = true;
                    record.expires = now_ms() + ANSWERED_MS;
                    self.state.storage().put("record", &record).await?;
                    self.state.storage().set_alarm(ANSWERED_MS as i64).await?;
                }
                Response::ok("")
            }
            _ => gone(),
        }
    }

    async fn alarm(&self) -> Result<Response> {
        self.state.storage().delete_all().await?;
        Response::ok("")
    }
}
