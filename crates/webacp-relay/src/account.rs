//! Accounts (`docs/DESIGN.md` §14): a device may belong to a wallet address
//! that signed in with sub3 (sub3.dev). Pages signed in as that address find
//! its devices here and connect without a pairing code; the device itself
//! then checks the user's wallet signature before anything reaches an agent.
//!
//! The relay's part is the first gate and the bookkeeping, not the trust:
//!
//! - sub3 session tokens (EdDSA JWTs, `{SUB3}/.well-known/jwks.json`) say
//!   which address a page or a device signed in as;
//! - one [`Account`] Durable Object per address keeps its devices, when it
//!   first signed in (the free week starts then), revoked browser keys, and
//!   whether it is a member (sub3 `/v1/access`, asked at most every few
//!   minutes). With no `SUB3_PRODUCT` configured nobody needs to be a member.

use std::cell::RefCell;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use webacp_proto::auth;
use webacp_proto::codes::close;
use worker::*;

use crate::{device_stub, internal, json_body, json_error, now_ms};

/// The free week, from the first sign-in.
pub const TRIAL_MS: u64 = 7 * 24 * 60 * 60 * 1000;
/// How long a membership answer from sub3 is reused.
const ACCESS_TTL_MS: u64 = 5 * 60 * 1000;
/// How long "not a member" is reused: short, so a membership just bought lets
/// the owner in within moments (sub3 asks for 30–60 s, spec §2).
const NON_MEMBER_TTL_MS: u64 = 30 * 1000;
/// How long the sub3 signing keys are reused before asking again.
const JWKS_TTL_MS: u64 = 10 * 60 * 1000;
/// The least time between two downloads of the sub3 signing keys. A token
/// signed by a key the relay does not know makes it ask sub3 again (a key
/// may have rotated in), but at most this often: tokens signed by no key at
/// all cannot make it download them on every request.
const JWKS_MIN_REFRESH_MS: u64 = 60 * 1000;
/// A device registers its owner with a token at most this old.
const OWNER_TOKEN_AGE_S: u64 = 10 * 60;
/// Revoked keys are kept this long (a key's permission lasts 30 days).
const REVOKED_KEEP_MS: u64 = 31 * 24 * 60 * 60 * 1000;

pub fn sub3_base(env: &Env) -> String {
    env.var("SUB3")
        .map(|v| v.to_string())
        .unwrap_or_else(|_| "https://sub3.dev".into())
        .trim_end_matches('/')
        .to_string()
}

/// The free week (`TRIAL_MS` overrides it, for tests).
pub(crate) fn trial_ms(env: &Env) -> u64 {
    env.var("TRIAL_MS")
        .ok()
        .and_then(|v| v.to_string().parse().ok())
        .unwrap_or(TRIAL_MS)
}

/// The membership product; none on a relay that sells none (self-hosted):
/// then nobody needs to be a member, signed in or paired.
pub(crate) fn product(env: &Env) -> Option<String> {
    env.var("SUB3_PRODUCT")
        .ok()
        .map(|v| v.to_string())
        .filter(|p| !p.is_empty())
}

/// The membership sub3 sells for the product (`SUB3_ITEM` overrides it): the
/// checkout page needs the item, or it says the link names no product or item.
fn member_item(env: &Env) -> String {
    env.var("SUB3_ITEM")
        .ok()
        .map(|v| v.to_string())
        .filter(|i| !i.is_empty())
        .unwrap_or_else(|| "pro".into())
}

/// sub3's checkout for the membership, paid for `owner` when there is one
/// (without, sub3 asks who pays).
pub(crate) fn checkout_url(env: &Env, product: &str, owner: Option<&str>) -> String {
    let mut url = format!(
        "{}/checkout?product={product}&item={}",
        sub3_base(env),
        member_item(env)
    );
    if let Some(owner) = owner.filter(|o| !o.is_empty()) {
        url.push_str("&user=");
        url.push_str(owner);
    }
    url
}

/// What a sub3 session token says, once its signature checked out.
#[derive(Debug, Clone)]
pub struct Token {
    /// Lowercase `0x` address.
    pub owner: String,
    pub audience: String,
    /// Unix seconds.
    pub issued: u64,
}

/// `(kid, x)` of each Ed25519 key, and when they were fetched (Unix ms).
type KeySet = (u64, Vec<(String, String)>);

thread_local! {
    static JWKS: RefCell<Option<KeySet>> = const { RefCell::new(None) };
}

/// Whether keys downloaded at `fetched` (Unix ms) still do at `now`: within
/// their time to live; and when a token asks for newer ones (`refresh`),
/// while they are younger than [`JWKS_MIN_REFRESH_MS`].
fn keys_still_do(fetched: u64, now: u64, refresh: bool) -> bool {
    let age = now.saturating_sub(fetched);
    age < if refresh {
        JWKS_MIN_REFRESH_MS
    } else {
        JWKS_TTL_MS
    }
}

async fn keys(env: &Env, refresh: bool) -> Result<Vec<(String, String)>> {
    let now = now_ms();
    let cached = JWKS.with(|c| {
        c.borrow()
            .as_ref()
            .filter(|(at, _)| keys_still_do(*at, now, refresh))
            .map(|(_, k)| k.clone())
    });
    if let Some(keys) = cached {
        return Ok(keys);
    }
    let url = format!("{}/.well-known/jwks.json", sub3_base(env));
    let mut response = Fetch::Url(Url::parse(&url)?).send().await?;
    if response.status_code() != 200 {
        return Err(Error::RustError(format!(
            "jwks fetch failed with status {}",
            response.status_code()
        )));
    }
    let body: Value = response.json().await?;
    let keys: Vec<(String, String)> = body["keys"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|k| k["kty"] == "OKP" && k["crv"] == "Ed25519")
        .filter_map(|k| Some((k["kid"].as_str()?.to_string(), k["x"].as_str()?.to_string())))
        .collect();
    // Never negative-cache an empty key list (e.g. transient sub3 outage).
    if !keys.is_empty() {
        JWKS.with(|c| *c.borrow_mut() = Some((now, keys.clone())));
    }
    Ok(keys)
}

/// The token's claims if sub3 signed it for this environment and it has not
/// expired.
pub async fn verify_token(env: &Env, token: &str) -> Option<Token> {
    let mut parts = token.split('.');
    let (Some(header), Some(claims), Some(signature), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return None;
    };
    let header: Value = serde_json::from_slice(&auth::unb64(header)?).ok()?;
    let claims: Value = serde_json::from_slice(&auth::unb64(claims)?).ok()?;
    if header["alg"] != "EdDSA" {
        return None;
    }
    let kid = header["kid"].as_str()?;
    let signed = &token[..token.len() - signature.len() - 1];
    let check = |keys: &[(String, String)]| {
        keys.iter()
            .any(|(k, x)| k == kid && auth::verify(x, signed, signature))
    };
    let mut ok = check(&keys(env, false).await.ok()?);
    if !ok {
        // A key rotated in since we last asked.
        ok = check(&keys(env, true).await.ok()?);
    }
    let now = now_ms() / 1000;
    let owner = claims["sub"].as_str()?;
    let valid_owner = owner.len() == 42
        && owner.starts_with("0x")
        && owner[2..]
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if !ok
        || claims["iss"].as_str()? != sub3_base(env)
        || claims["exp"].as_u64()? <= now
        || !valid_owner
    {
        return None;
    }
    Some(Token {
        owner: owner.to_string(),
        audience: claims["aud"].as_str()?.to_string(),
        issued: claims["iat"].as_u64()?,
    })
}

fn bearer(req: &Request) -> Option<String> {
    req.headers()
        .get("Authorization")
        .ok()??
        .strip_prefix("Bearer ")
        .map(str::to_string)
}

/// The token of a page: it must have been issued to the page's own origin.
async fn page_token(req: &Request, env: &Env) -> std::result::Result<Token, Response> {
    let refuse = |m: &str| json_error(m, 401).unwrap_or_else(|_| Response::error(m, 401).unwrap());
    let Some(token) = bearer(req) else {
        return Err(refuse("Sign in with sub3 first"));
    };
    let Some(token) = verify_token(env, &token).await else {
        return Err(refuse("The sub3 sign-in is not valid or has expired"));
    };
    let origin = req.headers().get("Origin").ok().flatten();
    if origin.as_deref() != Some(token.audience.as_str()) {
        return Err(refuse("The sub3 sign-in belongs to another website"));
    }
    Ok(token)
}

pub fn account_stub(env: &Env, owner: &str) -> Result<Stub> {
    env.durable_object("ACCOUNT")?
        .id_from_name(owner)?
        .get_stub()
}

#[derive(Deserialize)]
struct OwnerRequest {
    device: String,
    #[serde(rename = "pub")]
    public: String,
    /// A fresh sub3 token from the device's own sign-in, or none to sign out.
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    name: String,
    ts: u64,
    sig: String,
}

/// `POST /v1/owner`: a device says whose it is (or that it is nobody's any
/// more). Signed with the device key; the owner comes from a sub3 token the
/// device got by signing in on this computer (issued to a loopback address,
/// so a token a website obtained cannot be used to claim a device).
pub async fn owner(mut req: Request, env: &Env) -> Result<Response> {
    let body: OwnerRequest = match json_body(&mut req, "Malformed request").await? {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    if !auth::fresh(body.ts, now_ms()) {
        return json_error("The timestamp is too far from the relay's clock", 401);
    }
    let token = match &body.token {
        Some(token) => match verify_token(env, token).await {
            Some(t) => Some(t),
            None => return json_error("The sub3 sign-in is not valid or has expired", 401),
        },
        None => None,
    };
    let claimed = token.as_ref().map(|t| t.owner.as_str()).unwrap_or("");
    if !auth::verify_device(
        &body.device,
        &body.public,
        &auth::owner_text(&body.device, claimed, body.ts),
        &body.sig,
    ) {
        return json_error("Bad device signature", 401);
    }
    if let Some(t) = &token {
        let loopback = t.audience.starts_with("http://127.0.0.1:")
            || t.audience.starts_with("http://localhost:");
        if !loopback || now_ms() / 1000 > t.issued + OWNER_TOKEN_AGE_S {
            return json_error("Sign in on the computer itself (webacp login)", 401);
        }
    }
    let device = device_stub(env, &body.device)?;
    let mut answer = device
        .fetch_with_request(internal("/internal/owner", &json!({ "owner": claimed }))?)
        .await?;
    let previous: Value = answer.json().await?;
    if let Some(old) = previous["previous"]
        .as_str()
        .filter(|o| !o.is_empty() && *o != claimed)
    {
        account_stub(env, old)?
            .fetch_with_request(internal(
                "/internal/remove-device",
                &json!({ "id": body.device }),
            )?)
            .await?;
    }
    if let Some(t) = &token {
        let name: String = body.name.chars().take(80).collect();
        account_stub(env, &t.owner)?
            .fetch_with_request(internal(
                "/internal/add-device",
                &json!({ "id": body.device, "pub": body.public, "name": name, "first": previous["first"] }),
            )?)
            .await
    } else {
        Response::from_json(&json!({ "owner": null }))
    }
}

/// `GET /v1/devices` (a page, `Authorization: Bearer <sub3 token>`): the
/// signed-in address's devices, whether each is online, and the account.
pub async fn devices(req: Request, env: &Env) -> Result<Response> {
    let token = match page_token(&req, env).await {
        Ok(t) => t,
        Err(response) => return Ok(response),
    };
    let account = account_stub(env, &token.owner)?;
    let listed: Value = account
        .fetch_with_request(internal("/internal/devices", &json!({}))?)
        .await?
        .json()
        .await?;
    let mut devices = Vec::new();
    for d in listed["devices"].as_array().into_iter().flatten() {
        let id = d["id"].as_str().unwrap_or_default();
        let online: Value = device_stub(env, id)?
            .fetch_with_request(internal("/internal/online", &json!({}))?)
            .await?
            .json()
            .await?;
        let mut d = d.clone();
        d["online"] = online["online"].clone();
        devices.push(d);
    }
    Response::from_json(
        &json!({ "owner": token.owner, "devices": devices, "account": listed["account"] }),
    )
}

/// `POST /v1/account/revoke {key} | {before}` (a page signed in as the owner):
/// the relay refuses that browser key (or every page signed in before
/// `before`, Unix ms) from now on, and disconnects it everywhere. The
/// devices are told by the page as well; this covers the ones offline.
pub async fn revoke(mut req: Request, env: &Env) -> Result<Response> {
    let token = match page_token(&req, env).await {
        Ok(t) => t,
        Err(response) => return Ok(response),
    };
    let asked = "Say which key to revoke, or before when";
    let body: Value = match json_body(&mut req, asked).await? {
        Ok(body) => body,
        Err(refused) => return Ok(refused),
    };
    let key = body["key"].as_str().filter(|k| auth::valid_key(k));
    let before = body["before"].as_u64();
    if key.is_none() && before.is_none() {
        return json_error(asked, 400);
    }
    account_stub(env, &token.owner)?
        .fetch_with_request(internal(
            "/internal/revoke",
            &json!({ "key": key, "before": before }),
        )?)
        .await
}

/// `GET /v1/account?device&pub&ts&sig` (the device): its owner's account.
pub async fn status_for_device(env: &Env, url: &Url) -> Result<Response> {
    let q = |name: &str| {
        url.query_pairs()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.into_owned())
    };
    let (Some(device), Some(public), Some(ts), Some(sig)) =
        (q("device"), q("pub"), q("ts"), q("sig"))
    else {
        return json_error("device, pub, ts and sig are required", 400);
    };
    let ts: u64 = ts.parse().unwrap_or(0);
    if !auth::fresh(ts, now_ms())
        || !auth::verify_device(&device, &public, &auth::account_text(&device, ts), &sig)
    {
        return json_error("Bad or stale signature", 401);
    }
    let owner: Value = device_stub(env, &device)?
        .fetch_with_request(internal("/internal/owner", &json!({ "read": true }))?)
        .await?
        .json()
        .await?;
    let Some(owner) = owner["previous"].as_str().filter(|o| !o.is_empty()) else {
        return Response::from_json(&json!({ "owner": null }));
    };
    let status: Value = account_stub(env, owner)?
        .fetch_with_request(internal("/internal/status", &json!({}))?)
        .await?
        .json()
        .await?;
    Response::from_json(&json!({ "owner": owner, "account": status }))
}

/// What an account's object answers when a browser wants in.
#[derive(Debug, Deserialize)]
pub struct Admission {
    pub ok: bool,
    #[serde(default)]
    pub code: u16,
    #[serde(default)]
    pub reason: String,
}

/// Whether a page may connect to a device of `owner`: its key not revoked,
/// its sign-in not older than a "revoke everything before", and the account
/// in its free week or a member. `key` is None for a paired page (only the
/// membership counts).
pub async fn admit(
    env: &Env,
    owner: &str,
    key: Option<&str>,
    issued_s: Option<u64>,
) -> Result<Admission> {
    let mut answer = account_stub(env, owner)?
        .fetch_with_request(internal(
            "/internal/admit",
            &json!({ "key": key, "issued": issued_s }),
        )?)
        .await?;
    answer.json().await
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct DeviceEntry {
    id: String,
    /// The device's public key: the page checks it against `id` and uses it
    /// to check the device's end-to-end answer.
    #[serde(rename = "pub", default)]
    public: String,
    name: String,
    /// Unix ms.
    since: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Access {
    member: bool,
    /// Unix seconds, when the membership ends (if it does).
    until: Option<u64>,
    checked: u64,
}

#[durable_object]
pub struct Account {
    state: State,
    env: Env,
}

impl DurableObject for Account {
    fn new(state: State, env: Env) -> Self {
        Self { state, env }
    }

    async fn fetch(&self, mut req: Request) -> Result<Response> {
        let body: Value = req.json().await.unwrap_or(Value::Null);
        let storage = self.state.storage();
        match req.path().as_str() {
            "/internal/add-device" => {
                const MAX_DEVICES: usize = 64;
                let now = now_ms();
                // The free week is the computer's too: one used up with a
                // pairing code does not start again by signing in.
                let seen = body["first"].as_u64().unwrap_or(now).min(now);
                let first = storage.get::<u64>("first").await?;
                if first.is_none_or(|f| seen < f) {
                    storage.put("first", seen).await?;
                }
                let id = body["id"].as_str().unwrap_or_default().to_string();
                let mut devices = self.devices().await?;
                let since = devices.iter().find(|d| d.id == id).map_or(now, |d| d.since);
                devices.retain(|d| d.id != id);
                if devices.len() >= MAX_DEVICES {
                    return json_error("Too many devices on this account", 400);
                }
                let entry = DeviceEntry {
                    id,
                    public: body["pub"].as_str().unwrap_or_default().to_string(),
                    name: body["name"].as_str().unwrap_or_default().to_string(),
                    since,
                };
                devices.push(entry.clone());
                storage.put("devices", &devices).await?;
                Response::from_json(&json!({ "device": entry, "account": self.status().await? }))
            }
            "/internal/remove-device" => {
                let mut devices = self.devices().await?;
                devices.retain(|d| Some(d.id.as_str()) != body["id"].as_str());
                storage.put("devices", &devices).await?;
                Response::ok("")
            }
            "/internal/devices" => {
                let devices = self.devices().await?;
                Response::from_json(&json!({ "devices": devices, "account": self.status().await? }))
            }
            "/internal/status" => Response::from_json(&self.status().await?),
            "/internal/admit" => {
                let key = body["key"].as_str();
                if let Some(key) = key {
                    let revoked_until = storage
                        .get::<u64>(&format!("revoked:{key}"))
                        .await?
                        .unwrap_or(0);
                    if revoked_until > now_ms() {
                        return Response::from_json(
                            &json!({ "ok": false, "code": close::NOT_PAIRED, "reason": "This browser's permission was revoked: sign in again" }),
                        );
                    }
                    let before = storage.get::<u64>("before").await?.unwrap_or(0);
                    if body["issued"].as_u64().is_some_and(|s| s * 1000 < before) {
                        return Response::from_json(
                            &json!({ "ok": false, "code": close::NOT_PAIRED, "reason": "Sign-ins before a revocation no longer count: sign in again" }),
                        );
                    }
                }
                let status = self.status().await?;
                if status["allowed"] == false {
                    return Response::from_json(
                        &json!({ "ok": false, "code": close::UPGRADE_REQUIRED, "reason": format!("upgrade_required: the free week has ended; become a member at {}", status["upgrade"].as_str().unwrap_or_default()) }),
                    );
                }
                Response::from_json(&json!({ "ok": true }))
            }
            "/internal/revoke" => {
                let devices = self.devices().await?;
                let now = now_ms();
                let key = body["key"].as_str();
                let before = body["before"].as_u64();
                if let Some(key) = key {
                    storage
                        .put(&format!("revoked:{key}"), now + REVOKED_KEEP_MS)
                        .await?;
                }
                if let Some(before) = before {
                    // Never allow the revocation watermark to move backwards.
                    let existing = storage.get::<u64>("before").await?.unwrap_or(0);
                    let next = before.min(now).max(existing);
                    storage.put("before", next).await?;
                }
                let kick = json!({ "key": key, "accounts": before.is_some() });
                for d in &devices {
                    // Tolerate individual device DO failures so remaining devices still get kicked.
                    if let Ok(stub) = device_stub(&self.env, &d.id)
                        && let Ok(req) = internal("/internal/kick", &kick)
                    {
                        let _ = stub.fetch_with_request(req).await;
                    }
                }
                Response::from_json(&json!({ "revoked": true, "devices": devices.len() }))
            }
            _ => json_error("Unknown", 404),
        }
    }
}

impl Account {
    async fn devices(&self) -> Result<Vec<DeviceEntry>> {
        Ok(self
            .state
            .storage()
            .get::<Vec<DeviceEntry>>("devices")
            .await?
            .unwrap_or_default())
    }

    /// `{first, trialEnds, member, memberEnds, allowed, upgrade}`; times in Unix ms.
    async fn status(&self) -> Result<Value> {
        let first = self.state.storage().get::<u64>("first").await?;
        let trial_ends = first.map(|f| f + trial_ms(&self.env));
        let Some(product) = product(&self.env) else {
            return Ok(
                json!({ "first": first, "trialEnds": null, "member": null, "allowed": true }),
            );
        };
        let access = self.access(&product).await;
        let member = access.as_ref().map(|a| a.member);
        let in_trial = trial_ends.is_some_and(|t| now_ms() < t);
        // If sub3 cannot be asked, nobody is shut out for it.
        let allowed = in_trial || member.unwrap_or(true);
        Ok(json!({
            "first": first,
            "trialEnds": trial_ends,
            "member": member,
            "memberEnds": access.and_then(|a| a.until).map(|s| s * 1000),
            "allowed": allowed,
            "upgrade": self.checkout_url(&product),
        }))
    }

    /// sub3's checkout for the membership, paid for this account's owner.
    fn checkout_url(&self, product: &str) -> String {
        let owner = self.state.id().name();
        checkout_url(&self.env, product, owner.as_deref())
    }

    async fn access(&self, product: &str) -> Option<Access> {
        let storage = self.state.storage();
        let cached = storage.get::<Access>("access").await.ok().flatten();
        let ttl = self
            .env
            .var("ACCESS_TTL_MS")
            .ok()
            .and_then(|v| v.to_string().parse().ok())
            .unwrap_or(ACCESS_TTL_MS);
        let now = now_ms();
        if cached.as_ref().is_some_and(|a| {
            let ttl = if a.member {
                ttl
            } else {
                ttl.min(NON_MEMBER_TTL_MS)
            };
            now.saturating_sub(a.checked) < ttl
                && a.until
                    .is_none_or(|until_s| until_s.saturating_mul(1000) > now)
        }) {
            return cached;
        }
        let owner = self.state.id().name().unwrap_or_default();
        let mut url = Url::parse(&format!("{}/v1/access", sub3_base(&self.env))).ok()?;
        url.query_pairs_mut()
            .append_pair("product", product)
            .append_pair("user", &owner);
        let fetched: Option<Value> = async {
            let mut res = Fetch::Url(url).send().await.ok()?;
            if res.status_code() != 200 {
                return None;
            }
            res.json().await.ok()
        }
        .await;
        let Some(body) =
            fetched.filter(|b| b.get("membership").is_some() || b.get("lifetime").is_some())
        else {
            // Fail open on sub3 outage so users are not locked out by a stale `member: false`.
            return cached.filter(|a| a.member);
        };
        let active = body["membership"]["active"] == true;
        let lifetime = body["lifetime"].as_array().is_some_and(|l| !l.is_empty());
        let access = Access {
            member: active || lifetime,
            until: if lifetime {
                None
            } else {
                body["membership"]["end"].as_u64()
            },
            checked: now_ms(),
        };
        let _ = storage.put("access", &access).await;
        Some(access)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_token_from_an_unknown_key_refreshes_the_keys_at_most_once_a_minute() {
        let fetched = 1_000_000;
        // Within their time to live, the keys do.
        assert!(keys_still_do(fetched, fetched + JWKS_TTL_MS - 1, false));
        assert!(!keys_still_do(fetched, fetched + JWKS_TTL_MS, false));
        // A token they cannot check asks for newer ones: not if they are
        // younger than a minute.
        assert!(keys_still_do(fetched, fetched + 1, true));
        assert!(keys_still_do(
            fetched,
            fetched + JWKS_MIN_REFRESH_MS - 1,
            true
        ));
        assert!(!keys_still_do(fetched, fetched + JWKS_MIN_REFRESH_MS, true));
        // A clock that went back does not wrap around.
        assert!(keys_still_do(fetched, fetched - 5, true));
    }
}
