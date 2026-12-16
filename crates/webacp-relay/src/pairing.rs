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
//! The pairing check of `docs/PROTOCOL.md` §2.2 (commit, then reveal) comes
//! between 1 and 3: the page's `POST /v1/pair` carries `commit`, the
//! commitment to a secret nonce; the device, having read it, answers with
//! its own nonce and key (`POST /v1/pair/nonce`, signed); the page, seeing
//! them in its status, reveals its nonce (`POST /v1/pair/reveal`), which the
//! device reads in `/v1/pair/info`. Both then show the same six digits and
//! the device approves. The relay keeps what each side sent, in order, once:
//! the check itself is the page's and the device's, not the relay's. A
//! pairing without `commit` (pages and devices of 0.10.4 and earlier, and a
//! device registering a program key) approves as before; one with `commit`
//! is approved only by the device that answered it, so an older device
//! fails with a reason instead of showing a code that cannot match.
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
use webacp_proto::auth::{self, check, code};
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

/// Reserve one slot shared by pairing codes and invitations. A refused
/// attempt does not postpone the next slot's release.
fn reserve_slot(made: &mut Vec<u64>, now: u64) -> bool {
    made.retain(|t| now.saturating_sub(*t) < LIFETIME_MS);
    if made.len() >= MAX_PER_ADDRESS {
        return false;
    }
    made.push(now);
    true
}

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
    /// Why it was rejected, when the relay or the device said
    /// ([`REASONS`]).
    #[serde(default)]
    reason: Option<String>,
    /// The page's commitment to its nonce (the pairing check, §2.2); none
    /// from a page of 0.10.4 or earlier.
    #[serde(default)]
    commit: Option<String>,
    /// The device's answer to it: its key, name and nonce.
    #[serde(default)]
    answer: Option<Answer>,
    /// The page's nonce, revealed after the device answered.
    #[serde(default)]
    revealed: Option<String>,
}

/// The device's answer to a pairing check: its id, key, name and nonce.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Answer {
    device: String,
    #[serde(rename = "pub")]
    public: String,
    #[serde(default)]
    name: Option<String>,
    nonce: String,
}

/// Why a pairing was rejected, as the page reads it in its status:
/// `device_outdated`, a device without the pairing check tried to approve a
/// page that has it; `page_outdated`, the device refused a page without it.
const REASONS: &[&str] = &["device_outdated", "page_outdated"];

/// A refusal: the HTTP status and the reason for people.
type Refusal = (u16, &'static str);

const ALREADY_USED: Refusal = (410, "This pairing code was already used");
const DEVICE_OUTDATED: &str = "This page checks pairings with a newer check code than this webacp knows: update webacp on this computer (`webacp update`), then pair again with a new code from the page";

impl Record {
    fn new(
        origin: Option<String>,
        name: String,
        key: String,
        commit: Option<String>,
        now: u64,
    ) -> Record {
        Record {
            origin,
            name,
            key,
            expires: now + LIFETIME_MS,
            device: None,
            device_pub: None,
            device_name: None,
            rejected: false,
            reason: None,
            commit,
            answer: None,
            revealed: None,
        }
    }

    /// Neither approved nor rejected yet.
    fn open(&self) -> bool {
        self.device.is_none() && !self.rejected
    }

    /// What the page polling `GET /v1/pair/status` gets.
    fn status(&self) -> serde_json::Value {
        match (&self.device, self.rejected, &self.answer) {
            (Some(device), _, _) => serde_json::json!({
                "status": "approved", "device": device,
                "devicePub": self.device_pub, "deviceName": self.device_name,
            }),
            (None, true, _) => match &self.reason {
                Some(reason) => serde_json::json!({ "status": "rejected", "reason": reason }),
                None => serde_json::json!({ "status": "rejected" }),
            },
            // The device answered the check: the page reveals its nonce
            // (once) and shows the code while the person compares.
            (None, false, Some(answer)) => serde_json::json!({
                "status": "check", "device": answer.device, "devicePub": answer.public,
                "deviceName": answer.name, "nonce": answer.nonce,
                "revealed": self.revealed.is_some(), "expires": self.expires,
            }),
            (None, false, None) => {
                serde_json::json!({ "status": "pending", "expires": self.expires })
            }
        }
    }

    /// What the device reads in `GET /v1/pair/info`: who asks, with which
    /// key and commitment, and the page's nonce once revealed.
    fn info(&self) -> std::result::Result<serde_json::Value, Refusal> {
        if !self.open() {
            return Err(ALREADY_USED);
        }
        Ok(serde_json::json!({
            "origin": self.origin, "name": self.name, "expires": self.expires,
            "kind": if self.origin.is_some() { "web" } else { "program" },
            "key": self.key, "commit": self.commit, "nonce": self.revealed,
        }))
    }

    /// The device's nonce, kept once: only for a pairing with a commitment,
    /// before any other answer.
    fn take_answer(&mut self, answer: Answer) -> std::result::Result<(), Refusal> {
        if !self.open() {
            return Err(ALREADY_USED);
        }
        if self.commit.is_none() {
            return Err((
                409,
                "This page pairs without a commitment for the check code (an older page)",
            ));
        }
        match &self.answer {
            None => {
                self.answer = Some(answer);
                Ok(())
            }
            // The same answer again (a retry) changes nothing.
            Some(kept) if *kept == answer => Ok(()),
            Some(_) => Err((409, "Another answer to this pairing came first")),
        }
    }

    /// The page's nonce, after the device answered, if it opens the
    /// commitment. The same nonce again changes nothing; another never is.
    fn reveal(&mut self, key: &str, nonce: &str) -> std::result::Result<(), Refusal> {
        if key != self.key {
            return Err((404, "Unknown or expired pairing code"));
        }
        if !self.open() {
            return Err(ALREADY_USED);
        }
        let Some(commit) = &self.commit else {
            return Err((409, "This pairing has no commitment to reveal"));
        };
        if self.answer.is_none() {
            return Err((
                409,
                "The computer has not answered yet: reveal after it did",
            ));
        }
        if !check::opens(commit, &self.key, nonce) {
            return Err((400, "This nonce does not match the commitment"));
        }
        match &self.revealed {
            Some(kept) if kept != nonce => Err((409, "A nonce was already revealed")),
            _ => {
                self.revealed = Some(nonce.to_string());
                Ok(())
            }
        }
    }

    /// Whether `device` may approve now. A pairing with a commitment is
    /// approved only by the device that answered it, after the page
    /// revealed; a device that never answered is older than the check, and
    /// the pairing ends with that reason (the page tells the person).
    fn may_approve(&mut self, device: &str) -> std::result::Result<(), Refusal> {
        if !self.open() {
            return Err(ALREADY_USED);
        }
        if self.commit.is_none() {
            return Ok(());
        }
        match &self.answer {
            None => {
                self.rejected = true;
                self.reason = Some("device_outdated".into());
                Err((409, DEVICE_OUTDATED))
            }
            Some(answer) if answer.device != device => {
                Err((409, "Another computer answered this pairing"))
            }
            Some(_) if self.revealed.is_none() => Err((
                409,
                "The page has not shown its check code yet: wait for it, then compare",
            )),
            Some(_) => Ok(()),
        }
    }
}

#[derive(Deserialize)]
struct CreateRequest {
    key: String,
    #[serde(default)]
    name: String,
    /// An invitation from `webacp link` (a scanned QR code).
    #[serde(default)]
    invite: Option<String>,
    /// The commitment to the page's nonce (§2.2).
    #[serde(default)]
    commit: Option<String>,
}

#[derive(Deserialize)]
struct NonceRequest {
    code: String,
    device: String,
    #[serde(rename = "pub")]
    public: String,
    #[serde(default)]
    name: String,
    nonce: String,
    ts: u64,
    sig: String,
}

#[derive(Deserialize)]
struct RevealRequest {
    code: String,
    key: String,
    nonce: String,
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
    /// One of [`REASONS`]; anything else is left out.
    #[serde(default)]
    reason: Option<String>,
}

/// A name as shown: trimmed, no control characters, [`MAX_NAME`] at most.
fn clean_name(name: &str) -> String {
    name.trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_NAME)
        .collect()
}

/// A refusal as the answer to give.
fn refused((status, message): Refusal) -> Result<Response> {
    json_error(message, status)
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
            if body
                .commit
                .as_deref()
                .is_some_and(|c| !check::valid_nonce(c))
            {
                return json_error("`commit` must be a SHA-256 hash, base64url", 400);
            }
            let name = clean_name(&body.name);
            if origin.is_none() && name.is_empty() {
                return json_error("A program (no Origin header) must give its `name`", 400);
            }
            let invite = match body.invite.as_deref() {
                None => None,
                Some(id) if valid_invite(id) => Some(stub(env, &format!("invite:{id}"))?),
                Some(_) => return json_error("Malformed invitation", 400),
            };
            if let Some(invite) = &invite {
                let mut open = invite
                    .fetch_with_request(internal("/invite/status", &())?)
                    .await?;
                let unused = if open.status_code() == 200 {
                    open.json::<serde_json::Value>()
                        .await
                        .ok()
                        .is_some_and(|v| v["code"].is_null())
                } else {
                    false
                };
                if !unused {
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
                let record = Record::new(
                    origin.clone(),
                    name.clone(),
                    body.key.clone(),
                    body.commit.clone(),
                    now_ms(),
                );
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
            let device_name = clean_name(&body.name);
            stub(env, &code)?
                .fetch_with_request(internal(
                    "/approve",
                    &serde_json::json!({ "device": body.device, "pub": body.public, "name": device_name }),
                )?)
                .await
        }
        (Method::Post, "/v1/pair/nonce") => {
            let body: NonceRequest = match json_body(&mut req, "Malformed request").await? {
                Ok(body) => body,
                Err(refused) => return Ok(refused),
            };
            let Some(code) = code::normalize(&body.code) else {
                return json_error("Malformed pairing code", 400);
            };
            if !check::valid_nonce(&body.nonce) {
                return json_error("`nonce` must be 32 bytes, base64url", 400);
            }
            if !auth::fresh(body.ts, now_ms()) {
                return json_error(
                    "The timestamp is too far from the relay's clock: check this computer's clock",
                    401,
                );
            }
            if !auth::verify_device(
                &body.device,
                &body.public,
                &check::nonce_text(&code, &body.device, &body.nonce, body.ts),
                &body.sig,
            ) {
                return json_error("Bad device signature", 401);
            }
            let answer = Answer {
                device: body.device,
                public: body.public,
                name: Some(clean_name(&body.name)).filter(|n| !n.is_empty()),
                nonce: body.nonce,
            };
            stub(env, &code)?
                .fetch_with_request(internal("/nonce", &answer)?)
                .await
        }
        (Method::Post, "/v1/pair/reveal") => {
            let body: RevealRequest = match json_body(&mut req, "Malformed request").await? {
                Ok(body) => body,
                Err(refused) => return Ok(refused),
            };
            let Some(code) = code::normalize(&body.code) else {
                return json_error("Malformed pairing code", 400);
            };
            stub(env, &code)?
                .fetch_with_request(internal(
                    "/reveal",
                    &serde_json::json!({ "key": body.key, "nonce": body.nonce }),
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
            let reason = body.reason.filter(|r| REASONS.contains(&r.as_str()));
            stub(env, &code)?
                .fetch_with_request(internal(
                    "/reject",
                    &serde_json::json!({ "reason": reason }),
                )?)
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
                Response::from_json(&record.status())
            }
            "/info" => {
                let Some(record) = self.record().await? else {
                    return gone();
                };
                match record.info() {
                    Ok(info) => Response::from_json(&info),
                    Err(refusal) => refused(refusal),
                }
            }
            "/nonce" => {
                let answer: Answer = req.json().await?;
                let Some(mut record) = self.record().await? else {
                    return gone();
                };
                if let Err(refusal) = record.take_answer(answer) {
                    return refused(refusal);
                }
                self.state.storage().put("record", &record).await?;
                Response::from_json(&serde_json::json!({ "ok": true }))
            }
            "/reveal" => {
                let body: serde_json::Value = req.json().await?;
                let Some(mut record) = self.record().await? else {
                    return gone();
                };
                let key = body["key"].as_str().unwrap_or_default();
                let nonce = body["nonce"].as_str().unwrap_or_default();
                if let Err(refusal) = record.reveal(key, nonce) {
                    return refused(refusal);
                }
                self.state.storage().put("record", &record).await?;
                Response::from_json(&serde_json::json!({ "ok": true }))
            }
            "/approve" => {
                let body: serde_json::Value = req.json().await?;
                let device = body["device"].as_str().unwrap_or_default().to_string();
                let Some(mut record) = self.record().await? else {
                    return gone();
                };
                if let Err(refusal) = record.may_approve(&device) {
                    if record.rejected {
                        // An older device: the page reads why in its status.
                        record.expires = now_ms() + ANSWERED_MS;
                        self.state.storage().put("record", &record).await?;
                        self.state.storage().set_alarm(ANSWERED_MS as i64).await?;
                    }
                    return refused(refusal);
                }
                // Persist the approval claim before the cross-DO await so a concurrent
                // `/approve` or `/reject` cannot interleave while `device_stub` runs.
                let previous = record.clone();
                record.device = Some(device.clone());
                record.device_pub = body["pub"].as_str().map(str::to_owned);
                record.device_name = body["name"]
                    .as_str()
                    .filter(|n| !n.is_empty())
                    .map(str::to_owned);
                record.expires = now_ms() + ANSWERED_MS;
                self.state.storage().put("record", &record).await?;
                let grant = Grant {
                    key: record.key.clone(),
                    origin: record.origin.clone(),
                    name: record.name.clone(),
                    created: now_ms(),
                };
                let stored = device_stub(&self.env, &device)?
                    .fetch_with_request(internal("/internal/grant", &grant)?)
                    .await;
                if !matches!(stored, Ok(ref r) if r.status_code() == 200) {
                    let _ = self.state.storage().put("record", &previous).await;
                    return json_error("Could not store the pairing", 500);
                }
                self.state.storage().set_alarm(ANSWERED_MS as i64).await?;
                Response::from_json(&grant)
            }
            "/limit" => {
                // What one address made in the last ten minutes; deleted
                // by the alarm ten minutes after its last one.
                let mut made: Vec<u64> =
                    self.state.storage().get("made").await?.unwrap_or_default();
                if !reserve_slot(&mut made, now_ms()) {
                    return json_error("too many", 429);
                }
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
                let body: serde_json::Value = req.json().await?;
                let Some(mut record) = self.record().await? else {
                    return gone();
                };
                if record.device.is_none() {
                    record.rejected = true;
                    record.reason = body["reason"].as_str().map(str::to_owned);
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

#[cfg(test)]
mod tests {
    use super::*;
    use webacp_proto::auth::b64;

    const DEVICE: &str = "mzuhvlpymk6xo3epygfy5h4o";

    fn page_key() -> String {
        b64(&[9u8; 32])
    }

    fn record(page_nonce: Option<&str>) -> Record {
        Record::new(
            Some("https://app.example".into()),
            "App".into(),
            page_key(),
            page_nonce.map(|n| check::commitment(&page_key(), n)),
            1_000,
        )
    }

    fn answer(device: &str, nonce: &str) -> Answer {
        Answer {
            device: device.into(),
            public: "A".repeat(43),
            name: Some("mac".into()),
            nonce: nonce.into(),
        }
    }

    #[test]
    fn the_pairing_limit_releases_only_expired_slots() {
        let mut made = Vec::new();
        for t in 1..=60 {
            assert!(reserve_slot(&mut made, t));
        }
        // The window is open on the left. A backward clock cannot
        // drop entries and a rejected attempt cannot consume a slot.
        assert!(!reserve_slot(&mut made, 0));
        assert!(!reserve_slot(&mut made, 600_000));
        assert!(reserve_slot(&mut made, 600_001));
        assert!(!reserve_slot(&mut made, 600_001));
        assert!(reserve_slot(&mut made, 600_002));
        assert_eq!(made.len(), 60);
    }

    #[test]
    fn a_checked_pairing_goes_commit_answer_reveal_approve() {
        let (np, nd) = (b64(&[1u8; 32]), b64(&[2u8; 32]));
        let mut r = record(Some(&np));
        // The device reads the key and the commitment, no nonce yet.
        let info = r.info().unwrap();
        assert_eq!(info["key"], page_key());
        assert_eq!(info["commit"], check::commitment(&page_key(), &np));
        assert!(info["nonce"].is_null());
        assert_eq!(r.status()["status"], "pending");
        // Nothing to reveal before the device answered.
        assert_eq!(r.reveal(&page_key(), &np).unwrap_err().0, 409);
        // A device that approves without answering is older than the check:
        // the pairing ends, and the page reads why.
        assert_eq!(r.may_approve(DEVICE).unwrap_err().1, DEVICE_OUTDATED);
        assert_eq!(
            r.status(),
            serde_json::json!({ "status": "rejected", "reason": "device_outdated" })
        );

        let mut r = record(Some(&np));
        r.take_answer(answer(DEVICE, &nd)).unwrap();
        r.take_answer(answer(DEVICE, &nd)).unwrap(); // a retry
        assert_eq!(
            r.take_answer(answer(DEVICE, &b64(&[3u8; 32])))
                .unwrap_err()
                .0,
            409,
            "a second, different answer"
        );
        let status = r.status();
        assert_eq!(status["status"], "check");
        assert_eq!(status["nonce"], nd);
        assert_eq!(status["devicePub"], "A".repeat(43));
        assert_eq!(status["revealed"], false);
        // Approving before the page revealed: not yet, and not over.
        assert_eq!(r.may_approve(DEVICE).unwrap_err().0, 409);
        assert!(r.open());
        // A nonce that does not open the commitment, or another key's.
        assert_eq!(r.reveal(&page_key(), &b64(&[4u8; 32])).unwrap_err().0, 400);
        assert_eq!(r.reveal(&"B".repeat(43), &np).unwrap_err().0, 404);
        r.reveal(&page_key(), &np).unwrap();
        r.reveal(&page_key(), &np).unwrap(); // a retry
        assert_eq!(r.info().unwrap()["nonce"], np);
        assert_eq!(r.status()["revealed"], true);
        // Only the device that answered approves.
        assert_eq!(
            r.may_approve("aaaaaaaaaaaaaaaaaaaaaaaa").unwrap_err().0,
            409
        );
        r.may_approve(DEVICE).unwrap();
    }

    #[test]
    fn a_pairing_without_a_commitment_approves_as_before() {
        // Pages and devices of 0.10.4 and earlier; a program key's registration.
        let mut r = record(None);
        assert!(r.info().unwrap()["commit"].is_null());
        assert_eq!(
            r.take_answer(answer(DEVICE, &b64(&[2u8; 32])))
                .unwrap_err()
                .0,
            409
        );
        assert_eq!(r.reveal(&page_key(), &b64(&[1u8; 32])).unwrap_err().0, 409);
        r.may_approve(DEVICE).unwrap();
        r.device = Some(DEVICE.into());
        assert_eq!(r.status()["status"], "approved");
        assert_eq!(r.info().unwrap_err(), ALREADY_USED);
        assert_eq!(r.may_approve(DEVICE).unwrap_err(), ALREADY_USED);
    }

    #[test]
    fn a_rejection_says_why() {
        let mut r = record(Some(&b64(&[1u8; 32])));
        r.rejected = true;
        r.reason = Some("page_outdated".into());
        assert_eq!(
            r.status(),
            serde_json::json!({ "status": "rejected", "reason": "page_outdated" })
        );
        assert_eq!(
            r.take_answer(answer(DEVICE, &b64(&[2u8; 32]))).unwrap_err(),
            ALREADY_USED
        );
    }
}
