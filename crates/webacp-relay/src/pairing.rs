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

use serde::{Deserialize, Serialize};
use webacp_proto::auth::{self, code};
use worker::*;

use crate::{Grant, device_stub, internal, json_error, now_ms, query, random_bytes};

const LIFETIME_MS: u64 = 10 * 60 * 1000;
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
    env.durable_object("PAIRING")?.id_from_name(code)?.get_stub()
}

pub async fn route(mut req: Request, env: &Env, url: &Url) -> Result<Response> {
    match (req.method(), url.path()) {
        (Method::Post, "/v1/pair") => {
            let origin = req.headers().get("Origin")?;
            let Ok(body) = req.json::<CreateRequest>().await else {
                return json_error("Expected {\"key\": …, \"name\": …}", 400);
            };
            if !auth::valid_key(&body.key) {
                return json_error("`key` must be a 32-byte Ed25519 public key, base64url", 400);
            }
            let name: String = body.name.trim().chars().filter(|c| !c.is_control()).take(MAX_NAME).collect();
            if origin.is_none() && name.is_empty() {
                return json_error("A program (no Origin header) must give its `name`", 400);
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
                let response = stub(env, &code)?.fetch_with_request(internal("/create", &record)?).await?;
                if response.status_code() == 200 {
                    return Response::from_json(&serde_json::json!({
                        "code": code::display(&code),
                        "expires": record.expires,
                    }));
                }
            }
            json_error("Could not allocate a pairing code; try again", 503)
        }
        (Method::Get, "/v1/pair/status") => {
            let (Some(code), Some(key)) = (query(url, "code").and_then(|c| code::normalize(&c)), query(url, "key")) else {
                return json_error("code and key are required", 400);
            };
            stub(env, &code)?.fetch_with_request(internal("/status", &serde_json::json!({ "key": key }))?).await
        }
        (Method::Get, "/v1/pair/info") => {
            let Some(code) = query(url, "code").and_then(|c| code::normalize(&c)) else {
                return json_error("A pairing code (8 characters) is required", 400);
            };
            stub(env, &code)?.fetch_with_request(internal("/info", &())?).await
        }
        (Method::Post, "/v1/pair/approve") => {
            let Ok(body) = req.json::<ApproveRequest>().await else {
                return json_error("Malformed request", 400);
            };
            let Some(code) = code::normalize(&body.code) else {
                return json_error("Malformed pairing code", 400);
            };
            if !auth::fresh(body.ts, now_ms()) {
                return json_error("The timestamp is too far from the relay's clock: check this computer's clock", 401);
            }
            if !auth::verify_device(&body.device, &body.public, &auth::approve_text(&code, &body.device, body.ts), &body.sig) {
                return json_error("Bad device signature", 401);
            }
            let device_name: String = body.name.trim().chars().filter(|c| !c.is_control()).take(MAX_NAME).collect();
            stub(env, &code)?
                .fetch_with_request(internal(
                    "/approve",
                    &serde_json::json!({ "device": body.device, "pub": body.public, "name": device_name }),
                )?)
                .await
        }
        (Method::Post, "/v1/pair/reject") => {
            let Some(code) = req.json::<RejectRequest>().await.ok().and_then(|b| code::normalize(&b.code)) else {
                return json_error("Malformed request", 400);
            };
            stub(env, &code)?.fetch_with_request(internal("/reject", &())?).await
        }
        _ => json_error("Not found", 404),
    }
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
                let Some(record) = self.record().await? else { return gone() };
                if body["key"].as_str() != Some(record.key.as_str()) {
                    return gone();
                }
                let status = match (&record.device, record.rejected) {
                    (Some(device), _) => serde_json::json!({
                        "status": "approved", "device": device,
                        "devicePub": record.device_pub, "deviceName": record.device_name,
                    }),
                    (None, true) => serde_json::json!({ "status": "rejected" }),
                    (None, false) => serde_json::json!({ "status": "pending", "expires": record.expires }),
                };
                Response::from_json(&status)
            }
            "/info" => {
                let Some(record) = self.record().await? else { return gone() };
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
                let Some(mut record) = self.record().await? else { return gone() };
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
                record.device_name = body["name"].as_str().filter(|n| !n.is_empty()).map(str::to_owned);
                record.expires = now_ms() + ANSWERED_MS;
                self.state.storage().put("record", &record).await?;
                self.state.storage().set_alarm(ANSWERED_MS as i64).await?;
                Response::from_json(&grant)
            }
            "/reject" => {
                let Some(mut record) = self.record().await? else { return gone() };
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
