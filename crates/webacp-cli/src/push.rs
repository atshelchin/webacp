//! Web Push from the device (`docs/PROTOCOL.md` §3.15, `docs/DESIGN.md`
//! §19): a message for a browser that is not looking, sent straight to its
//! push service, without the relay.
//!
//! The page makes its push subscription with a VAPID key pair of its own
//! and hands both to the device over the channel. The device encrypts each
//! message to the subscription (RFC 8291, `aes128gcm`), signs the VAPID
//! token (RFC 8292) with that pair and POSTs it. The pair lets its holder
//! push to that one browser and nothing else.
//!
//! The endpoint is an address a page chose and this computer then calls, so
//! only the push services' own hosts are called ([`HOSTS`], and what
//! `[push] hosts` adds): https, the default port, no redirect followed.
//!
//! Subscriptions hold keys: they are kept with the device's own
//! (`push.json` in its home folder, readable by the user only), never in
//! the app's folder, where agents work. One belongs to the browser key that
//! registered it and goes when that key is no longer let in.

use std::collections::HashSet;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use aes_gcm::Aes128Gcm;
use aes_gcm::aead::{Aead as _, KeyInit as _};
use hkdf::Hkdf;
use p256::ecdsa::signature::Signer as _;
use p256::elliptic_curve::sec1::ToEncodedPoint as _;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use webacp_proto::auth::{b64, unb64};

use crate::channel::{INVALID_PARAMS, POLICY_DENIED};
use crate::home::{Home, now_ms};

/// `[push]` in config.toml.
#[derive(Debug, Default, Clone, Serialize, Deserialize, PartialEq)]
pub struct PushConfig {
    /// Push service hosts to call besides the built-in ones (each host
    /// itself and its subdomains).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub hosts: Vec<String>,
}

/// The push services of Chrome and Edge on Android (FCM), Firefox, Safari
/// and Edge: these hosts and their subdomains.
const HOSTS: [&str; 4] = [
    "fcm.googleapis.com",
    "push.services.mozilla.com",
    "push.apple.com",
    "notify.windows.com",
];
const FILE: &str = "push.json";
/// Subscriptions kept for one app; beyond that the oldest goes.
const MAX_PER_APP: usize = 8;
const MAX_ENDPOINT: usize = 2048;
/// How long a push service keeps a message for a browser that is away (s).
const TTL: &str = "86400";
/// The record size declared in the body (RFC 8188); one record is sent.
const RECORD_SIZE: u32 = 4096;
/// A message is cut (its `body`) to stay under this: push services take
/// about 4 KB.
const MAX_PLAINTEXT: usize = 3000;
const SEND_TIMEOUT: Duration = Duration::from_secs(10);
/// A send that failed is tried once more after this.
const RETRY_AFTER: Duration = Duration::from_secs(30);
/// What a VAPID token is good for (RFC 8292 allows 24 h at most).
const TOKEN_SECONDS: u64 = 12 * 3600;
const DEFAULT_SUBJECT: &str = "https://webacp.dev";

type Refusal = (i64, String);

/// One browser's subscription, as `push.json` keeps it.
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Subscription {
    /// The app's folder name (`workspace::dir_name`).
    app: String,
    /// The browser key that registered it.
    browser: String,
    endpoint: String,
    p256dh: String,
    auth: String,
    vapid_public: String,
    vapid_private: String,
    #[serde(default)]
    subject: String,
    #[serde(default)]
    lang: String,
    created: u64,
}

/// One POST to a push service.
pub struct Request {
    pub endpoint: String,
    pub headers: Vec<(&'static str, String)>,
    pub body: Vec<u8>,
}

/// How requests leave this computer (tests look at them instead).
pub trait Transport: Send + Sync {
    /// The status the push service answered, or why it could not be asked
    /// (without the address: it is the subscription's secret).
    fn post(&self, request: Request) -> Pin<Box<dyn Future<Output = Result<u16, String>> + Send>>;
}

struct Http(reqwest::Client);

impl Transport for Http {
    fn post(&self, request: Request) -> Pin<Box<dyn Future<Output = Result<u16, String>> + Send>> {
        let mut post = self.0.post(&request.endpoint).body(request.body);
        for (name, value) in request.headers {
            post = post.header(name, value);
        }
        Box::pin(async move {
            match post.send().await {
                Ok(response) => Ok(response.status().as_u16()),
                Err(error) => Err(error.without_url().to_string()),
            }
        })
    }
}

/// A send that did not arrive: for the page (`_webacp/push/test`) and the log.
struct Failed {
    subscription: Subscription,
    status: u16,
    error: String,
}

pub struct Push {
    /// `[push] hosts`, lowercase.
    hosts: Vec<String>,
    transport: Arc<dyn Transport>,
    retry_after: Duration,
    /// Writers of `push.json` in this process.
    writing: Mutex<()>,
}

impl Push {
    pub fn new(config: &PushConfig) -> Push {
        let client = crate::update::with_shell_proxy(
            reqwest::Client::builder()
                // A push service that answers "go elsewhere" is not followed there.
                .redirect(reqwest::redirect::Policy::none())
                .timeout(SEND_TIMEOUT)
                .user_agent(concat!("webacp/", env!("CARGO_PKG_VERSION"))),
        )
        .build()
        .expect("an HTTP client");
        Push::with(config, Arc::new(Http(client)), RETRY_AFTER)
    }

    fn with(config: &PushConfig, transport: Arc<dyn Transport>, retry_after: Duration) -> Push {
        let hosts = config
            .hosts
            .iter()
            .map(|host| host.trim().trim_matches('.').to_ascii_lowercase())
            .filter(|host| {
                !host.is_empty()
                    && host
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
            })
            .collect();
        Push {
            hosts,
            transport,
            retry_after,
            writing: Mutex::new(()),
        }
    }

    /// A push service that sends nothing, for tests: `sent` gets every
    /// request, `answers` are given in turn (201 when there are none left).
    #[cfg(test)]
    pub fn fake(hosts: &[&str]) -> (Push, Arc<fake::Outbox>) {
        let outbox = Arc::new(fake::Outbox::default());
        let config = PushConfig {
            hosts: hosts.iter().map(|h| h.to_string()).collect(),
        };
        (Push::with(&config, outbox.clone(), Duration::ZERO), outbox)
    }

    fn load(&self, home: &Home) -> Vec<Subscription> {
        let path = home.dir().join(FILE);
        match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_else(|error| {
                tracing::warn!(file = %path.display(), "unreadable, taken as no push subscriptions: {error}");
                Vec::new()
            }),
            Err(_) => Vec::new(),
        }
    }

    /// Change what is kept, whole or not at all.
    fn change<R>(
        &self,
        home: &Home,
        change: impl FnOnce(&mut Vec<Subscription>) -> R,
    ) -> anyhow::Result<R> {
        let _guard = self.writing.lock().unwrap();
        let mut all = self.load(home);
        let before = serde_json::to_string(&all)?;
        let result = change(&mut all);
        let text = serde_json::to_string_pretty(&all)?;
        if serde_json::to_string(&all)? != before {
            home.replace_private_file(FILE, &text)?;
        }
        Ok(result)
    }

    /// `_webacp/push/subscribe {endpoint, keys: {p256dh, auth}, vapid:
    /// {publicKey, privateKey}, subject?, lang?}` → `{subscribed: true}`, for
    /// `app` and the browser whose key is `browser`.
    pub fn subscribe(
        &self,
        home: &Home,
        app: &str,
        browser: &str,
        params: &Value,
    ) -> Result<Value, Refusal> {
        let invalid = |text: String| (INVALID_PARAMS, text);
        let text = |value: &Value, name: &str| {
            value
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| invalid(format!("`{name}` is required (a string)")))
        };
        let endpoint = text(&params["endpoint"], "endpoint")?;
        let url = allowed_endpoint(&endpoint, &self.hosts).map_err(invalid)?;
        let p256dh = text(&params["keys"]["p256dh"], "keys.p256dh")?;
        public_key(&p256dh).map_err(|e| invalid(format!("`keys.p256dh`: {e}")))?;
        let auth = text(&params["keys"]["auth"], "keys.auth")?;
        if unb64(&auth).is_none_or(|bytes| bytes.len() != 16) {
            return Err(invalid("`keys.auth`: 16 bytes, base64url".into()));
        }
        let vapid_public = text(&params["vapid"]["publicKey"], "vapid.publicKey")?;
        let public =
            public_key(&vapid_public).map_err(|e| invalid(format!("`vapid.publicKey`: {e}")))?;
        let vapid_private = text(&params["vapid"]["privateKey"], "vapid.privateKey")?;
        let secret =
            secret_key(&vapid_private).map_err(|e| invalid(format!("`vapid.privateKey`: {e}")))?;
        if secret.public_key() != public {
            return Err(invalid(
                "`vapid.privateKey` is not the key of `vapid.publicKey`".into(),
            ));
        }
        let subject = match &params["subject"] {
            Value::Null => String::new(),
            Value::String(subject) if subject.chars().count() <= 200 => subject.clone(),
            _ => {
                return Err(invalid(
                    "`subject`: an https: or mailto: address, at most 200 characters".into(),
                ));
            }
        };
        let lang = match &params["lang"] {
            Value::Null => "en".to_string(),
            Value::String(lang) if lang == "en" || lang == "zh" => lang.clone(),
            _ => return Err(invalid("`lang`: \"en\" or \"zh\"".into())),
        };
        let new = Subscription {
            app: app.to_string(),
            browser: browser.to_string(),
            endpoint: url.to_string(),
            p256dh,
            auth,
            vapid_public,
            vapid_private,
            subject,
            lang,
            created: now_ms(),
        };
        self.change(home, |all| {
            all.retain(|s| !(s.app == new.app && s.endpoint == new.endpoint));
            all.push(new);
            let of_app = |s: &&Subscription| s.app == app;
            while all.iter().filter(of_app).count() > MAX_PER_APP {
                let oldest = all
                    .iter()
                    .enumerate()
                    .filter(|(_, s)| s.app == app)
                    .min_by_key(|(_, s)| s.created)
                    .map(|(at, _)| at)
                    .expect("more than the limit");
                all.remove(oldest);
            }
        })
        .map_err(|e| {
            (
                POLICY_DENIED,
                format!("Could not keep the subscription: {e:#}"),
            )
        })?;
        tracing::info!(
            app,
            host = url.host_str().unwrap_or_default(),
            "a browser subscribed to pushes"
        );
        Ok(json!({ "subscribed": true }))
    }

    /// `_webacp/push/unsubscribe {endpoint}` → `{removed}`: this browser's
    /// own subscription of `app`.
    pub fn unsubscribe(
        &self,
        home: &Home,
        app: &str,
        browser: &str,
        params: &Value,
    ) -> Result<Value, Refusal> {
        let endpoint = same_address(params["endpoint"].as_str().ok_or((
            INVALID_PARAMS,
            "`endpoint` is required (a string)".to_string(),
        ))?);
        let removed = self
            .change(home, |all| {
                let before = all.len();
                all.retain(|s| !(s.app == app && s.browser == browser && s.endpoint == endpoint));
                all.len() != before
            })
            .map_err(|e| {
                (
                    POLICY_DENIED,
                    format!("Could not forget the subscription: {e:#}"),
                )
            })?;
        Ok(json!({ "removed": removed }))
    }

    /// `_webacp/push/test {endpoint?}` → `{sent, failed: [{endpoint, status,
    /// error}]}`: `message` to this browser's subscriptions of `app` (or the
    /// one named), waiting for the push services' answers. `failed` names
    /// hosts only.
    pub async fn test(
        &self,
        home: &Home,
        app: &str,
        browser: &str,
        params: &Value,
        message: Value,
    ) -> Result<Value, Refusal> {
        let named = match &params["endpoint"] {
            Value::Null => None,
            Value::String(endpoint) => Some(same_address(endpoint)),
            _ => return Err((INVALID_PARAMS, "`endpoint`: a string".into())),
        };
        let to: Vec<Subscription> = self
            .load(home)
            .into_iter()
            .filter(|s| s.app == app && s.browser == browser)
            .filter(|s| {
                named
                    .as_ref()
                    .is_none_or(|endpoint| s.endpoint == *endpoint)
            })
            .collect();
        if named.is_some() && to.is_empty() {
            return Err((
                INVALID_PARAMS,
                "This browser has no such subscription for this app".into(),
            ));
        }
        let count = to.len();
        let failed = self.send(home, to, None, &|_| message.clone()).await;
        let failed: Vec<Value> = failed
            .iter()
            .map(|f| json!({ "endpoint": host_of(&f.subscription.endpoint), "status": f.status, "error": f.error }))
            .collect();
        Ok(json!({ "sent": count - failed.len(), "failed": failed }))
    }

    /// Forget the subscriptions of browsers no longer let in: `trusted` is
    /// every (app, browser key) this device serves now.
    pub fn keep(&self, home: &Home, trusted: &HashSet<(String, String)>) {
        let dropped = self.change(home, |all| {
            let before = all.len();
            all.retain(|s| trusted.contains(&(s.app.clone(), s.browser.clone())));
            before - all.len()
        });
        match dropped {
            Ok(0) => {}
            Ok(count) => tracing::info!(
                count,
                "forgot the push subscriptions of browsers no longer let in"
            ),
            Err(error) => tracing::warn!("could not update the push subscriptions: {error:#}"),
        }
    }

    /// Tell the browsers of `app` that are not looking: `message(lang)` goes
    /// to each of its subscriptions except those of the `connected` browser
    /// keys (their pages are told on their channels). A send that fails is
    /// tried once more after [`RETRY_AFTER`]. How many arrived.
    pub async fn announce(
        &self,
        home: &Home,
        app: &str,
        connected: &HashSet<String>,
        topic: Option<&str>,
        message: &(dyn Fn(&str) -> Value + Sync),
    ) -> usize {
        let to: Vec<Subscription> = self
            .load(home)
            .into_iter()
            .filter(|s| s.app == app && !connected.contains(&s.browser))
            .collect();
        let count = to.len();
        if count == 0 {
            return 0;
        }
        let failed = self.send(home, to, topic, message).await;
        let mut arrived = count - failed.len();
        // Once more, but not where the push service no longer knows the
        // subscription: that one is gone.
        let again: Vec<Subscription> = failed
            .into_iter()
            .filter(|f| !matches!(f.status, 404 | 410))
            .map(|f| f.subscription)
            .collect();
        if again.is_empty() {
            return arrived;
        }
        tokio::time::sleep(self.retry_after).await;
        let tried = again.len();
        let failed = self.send(home, again, topic, message).await;
        arrived += tried - failed.len();
        for f in &failed {
            tracing::warn!(
                app,
                host = host_of(&f.subscription.endpoint),
                status = f.status,
                "a push did not arrive"
            );
        }
        arrived
    }

    /// POST `message(lang)` to each of `to`, all at once; the ones that
    /// failed. A subscription its push service no longer knows (404, 410)
    /// is forgotten.
    async fn send(
        &self,
        home: &Home,
        to: Vec<Subscription>,
        topic: Option<&str>,
        message: &(dyn Fn(&str) -> Value + Sync),
    ) -> Vec<Failed> {
        let now = now_ms() / 1000;
        let posts = to.into_iter().map(|subscription| {
            let request = request(
                &subscription,
                &self.hosts,
                topic,
                message(&subscription.lang),
                now,
            );
            let transport = self.transport.clone();
            async move {
                let outcome = match request {
                    Ok(request) => {
                        match tokio::time::timeout(SEND_TIMEOUT, transport.post(request)).await {
                            Ok(Ok(status)) if (200..300).contains(&status) => return None,
                            Ok(Ok(status)) => {
                                (status, format!("the push service answered {status}"))
                            }
                            Ok(Err(error)) => (0, error),
                            Err(_) => (0, "the push service did not answer in time".to_string()),
                        }
                    }
                    Err(error) => (0, error),
                };
                Some(Failed {
                    subscription,
                    status: outcome.0,
                    error: outcome.1,
                })
            }
        });
        let failed: Vec<Failed> = futures_util::future::join_all(posts)
            .await
            .into_iter()
            .flatten()
            .collect();
        let gone: Vec<(&str, &str)> = failed
            .iter()
            .filter(|f| matches!(f.status, 404 | 410))
            .map(|f| {
                (
                    f.subscription.app.as_str(),
                    f.subscription.endpoint.as_str(),
                )
            })
            .collect();
        if !gone.is_empty() {
            tracing::info!(
                count = gone.len(),
                "forgot push subscriptions their push service no longer knows"
            );
            let forgotten = self.change(home, |all| {
                all.retain(|s| !gone.contains(&(s.app.as_str(), s.endpoint.as_str())));
            });
            if let Err(error) = forgotten {
                tracing::warn!("could not forget a push subscription that ended: {error:#}");
            }
        }
        failed
    }
}

/// Forget the subscriptions of browsers this device no longer lets in (a
/// pairing revoked, an account's key revoked or run out). `false` when who
/// is let in cannot be read: nothing is sent then.
pub fn forget_revoked(cfg: &crate::Config) -> bool {
    match crate::workspace::trusted(&cfg.home) {
        Ok(trusted) => {
            let trusted = trusted.into_iter().map(|t| (t.app, t.key)).collect();
            cfg.push.keep(&cfg.home, &trusted);
            true
        }
        Err(error) => {
            tracing::warn!("push subscriptions are left alone, and none is used: {error:#}");
            false
        }
    }
}

/// What every push message of this device starts from.
pub fn message(cfg: &crate::Config, kind: &str, origin: Option<&str>) -> Value {
    json!({ "v": 1, "kind": kind, "origin": origin, "device": cfg.device, "deviceName": cfg.name, "t": now_ms() })
}

/// The `Topic` of messages about `what` (a later one replaces an earlier one
/// the browser has not got yet): 32 base64url characters.
pub fn topic(what: &str) -> String {
    b64(&Sha256::digest(what.as_bytes())[..24])
}

/// `endpoint` if this computer may call it: https, the default port, no
/// user or password, and a host that is one of the push services' (or of
/// `extra`) or a subdomain of one. An IP address never is.
fn allowed_endpoint(endpoint: &str, extra: &[String]) -> Result<reqwest::Url, String> {
    let refuse = |why: &str| format!("`endpoint` {why}");
    if endpoint.len() > MAX_ENDPOINT {
        return Err(refuse("is too long"));
    }
    let url = reqwest::Url::parse(endpoint).map_err(|_| refuse("is not an address"))?;
    if url.scheme() != "https" {
        return Err(refuse("must be https"));
    }
    if url.port().is_some() || !url.username().is_empty() || url.password().is_some() {
        return Err(refuse("must not name a port, a user or a password"));
    }
    let host = url
        .domain()
        .ok_or_else(|| refuse("must name a host, not an IP address"))?;
    let known = HOSTS
        .iter()
        .copied()
        .chain(extra.iter().map(String::as_str))
        .any(|service| {
            host == service
                || host
                    .strip_suffix(service)
                    .is_some_and(|rest| rest.ends_with('.'))
        });
    if !known {
        return Err(refuse(&format!(
            "is not at a push service this computer calls ({})",
            HOSTS.join(", ")
        )));
    }
    Ok(url)
}

/// `endpoint` written as it is kept (so the same one compares equal).
fn same_address(endpoint: &str) -> String {
    reqwest::Url::parse(endpoint)
        .map(|url| url.to_string())
        .unwrap_or_else(|_| endpoint.to_string())
}

/// The host of an endpoint: all of it that is ever logged or told.
fn host_of(endpoint: &str) -> String {
    reqwest::Url::parse(endpoint)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned))
        .unwrap_or_default()
}

/// A P-256 public key: 65 bytes, uncompressed, base64url.
fn public_key(text: &str) -> Result<p256::PublicKey, String> {
    let bytes = unb64(text).ok_or("not base64url")?;
    if bytes.len() != 65 || bytes[0] != 4 {
        return Err("an uncompressed P-256 point is 65 bytes".into());
    }
    p256::PublicKey::from_sec1_bytes(&bytes).map_err(|_| "not a point on P-256".into())
}

/// A P-256 private key: the 32 bytes of its scalar, base64url.
fn secret_key(text: &str) -> Result<p256::SecretKey, String> {
    let bytes = unb64(text).ok_or("not base64url")?;
    if bytes.len() != 32 {
        return Err("a P-256 private key is 32 bytes".into());
    }
    p256::SecretKey::from_slice(&bytes).map_err(|_| "not a P-256 private key".into())
}

/// The request that carries `message` to `subscription`, signed for `now`
/// (Unix seconds).
fn request(
    subscription: &Subscription,
    extra: &[String],
    topic: Option<&str>,
    message: Value,
    now: u64,
) -> Result<Request, String> {
    // Checked again: what is kept may be older than the list of hosts.
    let url = allowed_endpoint(&subscription.endpoint, extra)?;
    let receiver = public_key(&subscription.p256dh)?;
    let auth = unb64(&subscription.auth).ok_or("the subscription's secret is unreadable")?;
    let vapid = secret_key(&subscription.vapid_private)?;
    let mut sender = [0u8; 32];
    let mut salt = [0u8; 16];
    // A new key and salt for every message (RFC 8291 §3.1).
    let sender = loop {
        getrandom::fill(&mut sender).map_err(|e| format!("no randomness: {e}"))?;
        if let Ok(key) = p256::SecretKey::from_slice(&sender) {
            break key;
        }
    };
    getrandom::fill(&mut salt).map_err(|e| format!("no randomness: {e}"))?;
    let body = encrypt(&fit(message), &receiver, &auth, &sender, &salt)?;
    let subject = match subscription.subject.as_str() {
        s if s.starts_with("https:") || s.starts_with("mailto:") => s,
        _ => DEFAULT_SUBJECT,
    };
    let audience = url.origin().ascii_serialization();
    let mut headers = vec![
        ("TTL", TTL.to_string()),
        ("Urgency", "normal".to_string()),
        ("Content-Encoding", "aes128gcm".to_string()),
        ("Content-Type", "application/octet-stream".to_string()),
        (
            "Authorization",
            authorization(&audience, subject, &vapid, &subscription.vapid_public, now),
        ),
    ];
    if let Some(topic) = topic {
        headers.push(("Topic", topic.to_string()));
    }
    Ok(Request {
        endpoint: url.to_string(),
        headers,
        body,
    })
}

/// `message` as the bytes to encrypt, its `body` cut if it would not fit.
fn fit(mut message: Value) -> Vec<u8> {
    loop {
        let text = message.to_string();
        let over = text.len().saturating_sub(MAX_PLAINTEXT);
        let Some(body) = message["body"]
            .as_str()
            .filter(|b| over > 0 && !b.is_empty())
        else {
            return text.into_bytes();
        };
        let mut keep = body.len().saturating_sub(over + '…'.len_utf8());
        while !body.is_char_boundary(keep) {
            keep -= 1;
        }
        message["body"] = match keep {
            0 => json!(""),
            keep => json!(format!("{}…", &body[..keep])),
        };
    }
}

/// RFC 8291 (`aes128gcm`, RFC 8188) with one record: the body to POST, for
/// the browser whose key is `receiver` and secret `auth`. `sender` and `salt`
/// are fresh for every message (fixed in the RFC's example).
fn encrypt(
    plaintext: &[u8],
    receiver: &p256::PublicKey,
    auth: &[u8],
    sender: &p256::SecretKey,
    salt: &[u8; 16],
) -> Result<Vec<u8>, String> {
    // The record: the data, then 2 for "the last record" (no padding), then
    // the 16 bytes AES-GCM adds.
    if plaintext.len() + 1 + 16 > RECORD_SIZE as usize {
        return Err("the message is too large for a push".into());
    }
    let ua_public = receiver.to_encoded_point(false);
    let as_public = sender.public_key().to_encoded_point(false);
    let shared = p256::ecdh::diffie_hellman(sender.to_nonzero_scalar(), receiver.as_affine());
    let short = |_| "key derivation".to_string();
    let mut info = b"WebPush: info\0".to_vec();
    info.extend_from_slice(ua_public.as_bytes());
    info.extend_from_slice(as_public.as_bytes());
    let mut ikm = [0u8; 32];
    Hkdf::<Sha256>::new(Some(auth), shared.raw_secret_bytes())
        .expand(&info, &mut ikm)
        .map_err(short)?;
    let prk = Hkdf::<Sha256>::new(Some(salt), &ikm);
    let mut key = [0u8; 16];
    prk.expand(b"Content-Encoding: aes128gcm\0", &mut key)
        .map_err(short)?;
    let mut nonce = [0u8; 12];
    prk.expand(b"Content-Encoding: nonce\0", &mut nonce)
        .map_err(short)?;
    let mut record = plaintext.to_vec();
    record.push(2);
    let sealed = Aes128Gcm::new_from_slice(&key)
        .expect("16 bytes")
        .encrypt(aes_gcm::Nonce::from_slice(&nonce), record.as_slice())
        .map_err(|_| "encryption".to_string())?;
    let mut body = Vec::with_capacity(86 + sealed.len());
    body.extend_from_slice(salt);
    body.extend_from_slice(&RECORD_SIZE.to_be_bytes());
    body.push(as_public.as_bytes().len() as u8);
    body.extend_from_slice(as_public.as_bytes());
    body.extend_from_slice(&sealed);
    Ok(body)
}

/// The `Authorization` header of RFC 8292: a token for the push service at
/// `audience`, signed (ES256) with the subscription's VAPID key.
fn authorization(
    audience: &str,
    subject: &str,
    key: &p256::SecretKey,
    public: &str,
    now: u64,
) -> String {
    let header = b64(br#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = json!({ "aud": audience, "exp": now + TOKEN_SECONDS, "sub": subject });
    let signed = format!("{header}.{}", b64(claims.to_string().as_bytes()));
    let signature: p256::ecdsa::Signature =
        p256::ecdsa::SigningKey::from(key).sign(signed.as_bytes());
    format!(
        "vapid t={signed}.{}, k={public}",
        b64(&signature.to_bytes())
    )
}

/// A push service for tests.
#[cfg(test)]
pub mod fake {
    use super::*;
    use std::collections::VecDeque;

    #[derive(Default)]
    pub struct Outbox {
        pub sent: Mutex<Vec<Request>>,
        pub answers: Mutex<VecDeque<Result<u16, String>>>,
        /// Told of every request, when a test waits for one.
        pub told: Mutex<Option<tokio::sync::mpsc::UnboundedSender<()>>>,
    }

    impl Transport for Outbox {
        fn post(
            &self,
            request: Request,
        ) -> Pin<Box<dyn Future<Output = Result<u16, String>> + Send>> {
            self.sent.lock().unwrap().push(request);
            if let Some(told) = self.told.lock().unwrap().as_ref() {
                let _ = told.send(());
            }
            let answer = self.answers.lock().unwrap().pop_front().unwrap_or(Ok(201));
            Box::pin(async move { answer })
        }
    }

    /// A browser's side of a subscription: what it gives the page, and the
    /// key it reads messages with.
    pub struct Browser {
        pub secret: p256::SecretKey,
        pub auth: [u8; 16],
        pub vapid: p256::SecretKey,
    }

    impl Browser {
        pub fn new(seed: u8) -> Browser {
            Browser {
                secret: p256::SecretKey::from_slice(&[seed; 32]).unwrap(),
                auth: [seed.wrapping_add(1); 16],
                vapid: p256::SecretKey::from_slice(&[seed.wrapping_add(2); 32]).unwrap(),
            }
        }

        /// The params of `_webacp/push/subscribe` for `endpoint`.
        pub fn subscription(&self, endpoint: &str) -> Value {
            let point =
                |key: &p256::SecretKey| b64(key.public_key().to_encoded_point(false).as_bytes());
            json!({
                "endpoint": endpoint,
                "keys": { "p256dh": point(&self.secret), "auth": b64(&self.auth) },
                "vapid": { "publicKey": point(&self.vapid), "privateKey": b64(&self.vapid.to_bytes()) },
            })
        }

        /// What a request's body says, read as the browser does.
        pub fn read(&self, body: &[u8]) -> Value {
            serde_json::from_slice(&decrypt(body, &self.secret, &self.auth)).unwrap()
        }
    }

    /// RFC 8291 from the receiving side.
    pub fn decrypt(body: &[u8], receiver: &p256::SecretKey, auth: &[u8]) -> Vec<u8> {
        let (salt, rest) = body.split_at(16);
        assert_eq!(rest[..4], RECORD_SIZE.to_be_bytes());
        assert_eq!(rest[4], 65);
        let (as_public, sealed) = rest[5..].split_at(65);
        let sender = p256::PublicKey::from_sec1_bytes(as_public).unwrap();
        let shared = p256::ecdh::diffie_hellman(receiver.to_nonzero_scalar(), sender.as_affine());
        let mut info = b"WebPush: info\0".to_vec();
        info.extend_from_slice(receiver.public_key().to_encoded_point(false).as_bytes());
        info.extend_from_slice(as_public);
        let mut ikm = [0u8; 32];
        Hkdf::<Sha256>::new(Some(auth), shared.raw_secret_bytes())
            .expand(&info, &mut ikm)
            .unwrap();
        let prk = Hkdf::<Sha256>::new(Some(salt), &ikm);
        let (mut key, mut nonce) = ([0u8; 16], [0u8; 12]);
        prk.expand(b"Content-Encoding: aes128gcm\0", &mut key)
            .unwrap();
        prk.expand(b"Content-Encoding: nonce\0", &mut nonce)
            .unwrap();
        let mut record = Aes128Gcm::new_from_slice(&key)
            .unwrap()
            .decrypt(aes_gcm::Nonce::from_slice(&nonce), sealed)
            .expect("the browser can read it");
        assert_eq!(record.pop(), Some(2), "one record, the last");
        record
    }
}

#[cfg(test)]
mod tests {
    use super::fake::{Browser, decrypt};
    use super::*;
    use p256::ecdsa::signature::Verifier as _;

    fn home(name: &str) -> Home {
        let dir = std::env::temp_dir().join(format!("webacp-push-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        Home::at(dir)
    }

    const FCM: &str = "https://fcm.googleapis.com/fcm/send/abc";

    #[test]
    fn only_push_services_are_called() {
        let extra = ["push.example.com".to_string()];
        for ok in [
            "https://fcm.googleapis.com/fcm/send/abc:def",
            "https://updates.push.services.mozilla.com/wpush/v2/gAAA",
            "https://web.push.apple.com/QGk",
            "https://wns2-by3p.notify.windows.com/w/?token=BQYAAAB",
            "https://FCM.Googleapis.com/x",
            "https://fcm.googleapis.com:443/x",
            "https://push.example.com/x",
            "https://eu.push.example.com/x",
        ] {
            assert!(allowed_endpoint(ok, &extra).is_ok(), "{ok}");
        }
        for bad in [
            "http://fcm.googleapis.com/fcm/send/abc",
            "https://fcm.googleapis.com.evil.com/x",
            "https://evilfcm.googleapis.com.evil/x",
            "https://notfcm.googleapis.com/x",
            "https://googleapis.com/x",
            "https://evil.com/fcm.googleapis.com",
            "https://evil.com/?h=fcm.googleapis.com",
            "https://evil.com#@fcm.googleapis.com/",
            "https://fcm.googleapis.com@evil.com/x",
            "https://user@fcm.googleapis.com/x",
            "https://user:pass@fcm.googleapis.com/x",
            "https://fcm.googleapis.com:8443/x",
            "https://fcm.googleapis.com:80/x",
            "https://fcm.googleapis.com./x",
            "https://127.0.0.1/x",
            "https://2130706433/x",
            "https://0x7f.1/x",
            "https://[::1]/x",
            "https://169.254.169.254/latest/meta-data",
            "https://localhost/x",
            "https://example.com/x",
            "wss://fcm.googleapis.com/x",
            "file:///etc/passwd",
            "fcm.googleapis.com/x",
            "",
        ] {
            assert!(allowed_endpoint(bad, &extra).is_err(), "{bad}");
        }
        assert!(allowed_endpoint("https://push.example.com/x", &[]).is_err());
        let long = format!("https://fcm.googleapis.com/{}", "a".repeat(MAX_ENDPOINT));
        assert!(allowed_endpoint(&long, &[]).is_err());
        // What `[push] hosts` may hold: host names, nothing that widens the rule.
        let (push, _) = Push::fake(&[
            "Push.Example.com.",
            "",
            " ",
            "a/b",
            "*.example.org",
            "x.test",
        ]);
        assert_eq!(push.hosts, ["push.example.com", "x.test"]);
    }

    /// RFC 8291, Appendix A.
    #[test]
    fn the_message_is_encrypted_as_rfc_8291_says() {
        let plaintext = b"When I grow up, I want to be a watermelon";
        let receiver_secret = secret_key("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94").unwrap();
        let receiver = public_key(
            "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        )
        .unwrap();
        assert_eq!(receiver_secret.public_key(), receiver);
        let auth = unb64("BTBZMqHH6r4Tts7J_aSIgg").unwrap();
        let sender = secret_key("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw").unwrap();
        assert_eq!(
            b64(sender.public_key().to_encoded_point(false).as_bytes()),
            "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8"
        );
        let salt: [u8; 16] = unb64("DGv6ra1nlYgDCS1FRnbzlw").unwrap().try_into().unwrap();
        let body = encrypt(plaintext, &receiver, &auth, &sender, &salt).unwrap();
        assert_eq!(
            b64(&body),
            "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
        );
        assert_eq!(decrypt(&body, &receiver_secret, &auth), plaintext);
        assert!(
            encrypt(&[0u8; 4096], &receiver, &auth, &sender, &salt).is_err(),
            "one record only"
        );
    }

    #[test]
    fn the_vapid_token_is_signed_with_the_subscriptions_key() {
        let browser = Browser::new(7);
        let public = b64(browser
            .vapid
            .public_key()
            .to_encoded_point(false)
            .as_bytes());
        let header = authorization(
            "https://fcm.googleapis.com",
            "mailto:me@example.com",
            &browser.vapid,
            &public,
            1_800_000_000,
        );
        let rest = header.strip_prefix("vapid t=").unwrap();
        let (token, key) = rest.split_once(", k=").unwrap();
        assert_eq!(key, public);
        let parts: Vec<&str> = token.split('.').collect();
        assert_eq!(parts.len(), 3);
        let json = |part: &str| serde_json::from_slice::<Value>(&unb64(part).unwrap()).unwrap();
        assert_eq!(json(parts[0]), json!({ "typ": "JWT", "alg": "ES256" }));
        assert_eq!(
            json(parts[1]),
            json!({ "aud": "https://fcm.googleapis.com", "exp": 1_800_000_000u64 + 12 * 3600, "sub": "mailto:me@example.com" })
        );
        let signature = p256::ecdsa::Signature::from_slice(&unb64(parts[2]).unwrap())
            .expect("r and s, 64 bytes");
        let verifier = p256::ecdsa::VerifyingKey::from(public_key(key).unwrap());
        let signed = format!("{}.{}", parts[0], parts[1]);
        assert!(verifier.verify(signed.as_bytes(), &signature).is_ok());
        assert!(verifier.verify(b"another.token", &signature).is_err());
    }

    #[test]
    fn a_subscription_must_be_whole_and_its_keys_a_pair() {
        let home = home("subscribe");
        let (push, _) = Push::fake(&[]);
        let browser = Browser::new(1);
        let good = browser.subscription(FCM);
        let with = |path: &str, value: Value| {
            let mut params = good.clone();
            *params.pointer_mut(path).unwrap() = value;
            params
        };
        let other = Browser::new(9).subscription(FCM);
        let bad = [
            json!({}),
            with("/endpoint", json!(7)),
            with("/endpoint", json!("https://evil.example/x")),
            with("/endpoint", json!("http://fcm.googleapis.com/x")),
            with("/keys/p256dh", json!("AAAA")),
            with("/keys/p256dh", json!(b64(&[4u8; 65]))),
            with("/keys/p256dh", Value::Null),
            with("/keys/auth", json!(b64(&[1u8; 15]))),
            with("/keys/auth", json!("not base64!")),
            with("/keys", json!("x")),
            with("/vapid/publicKey", json!(b64(&[4u8; 65]))),
            with("/vapid/privateKey", json!(b64(&[0u8; 32]))),
            with("/vapid/privateKey", json!(b64(&[1u8; 31]))),
            // A private key that is not the public key's.
            with("/vapid/privateKey", other["vapid"]["privateKey"].clone()),
            with("/vapid", Value::Null),
        ];
        for params in &bad {
            let refused = push.subscribe(&home, "a.example", "key-1", params);
            assert_eq!(refused.unwrap_err().0, INVALID_PARAMS, "{params}");
        }
        for (name, value) in [
            ("subject", json!(5)),
            ("subject", json!("x".repeat(201))),
            ("lang", json!("fr")),
            ("lang", json!(1)),
        ] {
            let mut params = good.clone();
            params[name] = value;
            assert!(
                push.subscribe(&home, "a.example", "key-1", &params)
                    .is_err(),
                "{name}"
            );
        }
        assert!(
            !home.dir().join(FILE).exists(),
            "nothing is kept of a refused one"
        );
        let mut params = good.clone();
        params["subject"] = json!("mailto:me@example.com");
        params["lang"] = json!("zh");
        assert_eq!(
            push.subscribe(&home, "a.example", "key-1", &params)
                .unwrap(),
            json!({ "subscribed": true })
        );
        let kept = push.load(&home);
        assert_eq!(
            (kept.len(), kept[0].lang.as_str(), kept[0].browser.as_str()),
            (1, "zh", "key-1")
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(home.dir().join(FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600, "it holds keys");
        }
        let _ = std::fs::remove_dir_all(home.dir());
    }

    #[test]
    fn subscriptions_are_replaced_capped_and_each_browsers_own() {
        let home = home("lifecycle");
        let (push, _) = Push::fake(&[]);
        let browser = Browser::new(1);
        let endpoint = |n: usize| format!("https://fcm.googleapis.com/fcm/send/{n}");
        for n in 0..MAX_PER_APP {
            push.subscribe(
                &home,
                "a.example",
                "key-1",
                &browser.subscription(&endpoint(n)),
            )
            .unwrap();
        }
        // The same endpoint again: replaced, not added.
        let mut again = browser.subscription(&endpoint(3));
        again["lang"] = json!("zh");
        push.subscribe(&home, "a.example", "key-2", &again).unwrap();
        let kept = push.load(&home);
        assert_eq!(kept.len(), MAX_PER_APP);
        let replaced = kept.iter().find(|s| s.endpoint == endpoint(3)).unwrap();
        assert_eq!(
            (replaced.lang.as_str(), replaced.browser.as_str()),
            ("zh", "key-2")
        );
        // Another app's do not count against this one's.
        push.subscribe(
            &home,
            "b.example",
            "key-9",
            &browser.subscription(&endpoint(100)),
        )
        .unwrap();
        // One more: the oldest of this app goes.
        push.change(&home, |all| {
            for (age, s) in all.iter_mut().enumerate() {
                s.created = 1000 + age as u64;
            }
        })
        .unwrap();
        push.subscribe(
            &home,
            "a.example",
            "key-1",
            &browser.subscription(&endpoint(50)),
        )
        .unwrap();
        let kept = push.load(&home);
        let of_a: Vec<&str> = kept
            .iter()
            .filter(|s| s.app == "a.example")
            .map(|s| s.endpoint.as_str())
            .collect();
        assert_eq!(of_a.len(), MAX_PER_APP);
        assert!(!of_a.contains(&endpoint(0).as_str()) && of_a.contains(&endpoint(50).as_str()));
        assert_eq!(kept.iter().filter(|s| s.app == "b.example").count(), 1);

        // Unsubscribing: only this app's, only this browser's.
        let gone = |app: &str, key: &str, n: usize| {
            push.unsubscribe(&home, app, key, &json!({ "endpoint": endpoint(n) }))
                .unwrap()["removed"]
                .as_bool()
                .unwrap()
        };
        assert!(!gone("b.example", "key-1", 50), "another app's");
        assert!(!gone("a.example", "key-2", 50), "another browser's");
        assert!(gone("a.example", "key-1", 50));
        assert!(!gone("a.example", "key-1", 50), "already gone");
        assert!(
            push.unsubscribe(&home, "a.example", "key-1", &json!({}))
                .is_err()
        );

        // A browser no longer let in: its subscriptions go.
        let trusted = HashSet::from([("a.example".to_string(), "key-1".to_string())]);
        push.keep(&home, &trusted);
        let kept = push.load(&home);
        assert!(
            kept.iter()
                .all(|s| s.app == "a.example" && s.browser == "key-1")
        );
        assert_eq!(kept.len(), MAX_PER_APP - 2);

        // A file that is not what it should be: no subscriptions, no crash.
        std::fs::write(home.dir().join(FILE), "{ not json").unwrap();
        assert!(push.load(&home).is_empty());
        let _ = std::fs::remove_dir_all(home.dir());
    }

    fn header<'a>(request: &'a Request, name: &str) -> Option<&'a str> {
        request
            .headers
            .iter()
            .find(|(n, _)| *n == name)
            .map(|(_, v)| v.as_str())
    }

    #[tokio::test]
    async fn a_push_is_one_exact_request_the_browser_can_read() {
        let home = home("request");
        let (push, outbox) = Push::fake(&[]);
        let browser = Browser::new(3);
        let mut params = browser.subscription(FCM);
        params["subject"] = json!("javascript:alert(1)");
        push.subscribe(&home, "a.example", "key-1", &params)
            .unwrap();
        let topic = topic("task:daily-review");
        assert_eq!(topic.len(), 32);
        let said =
            |lang: &str| json!({ "v": 1, "kind": "task", "lang": lang, "body": "12 cards due" });
        let none = HashSet::new();
        let arrived = push
            .announce(&home, "a.example", &none, Some(&topic), &said)
            .await;
        assert_eq!(arrived, 1);
        let sent = outbox.sent.lock().unwrap();
        let [request] = sent.as_slice() else {
            panic!("one request, not {}", sent.len())
        };
        assert_eq!(request.endpoint, FCM);
        let names: Vec<&str> = request.headers.iter().map(|(n, _)| *n).collect();
        assert_eq!(
            names,
            [
                "TTL",
                "Urgency",
                "Content-Encoding",
                "Content-Type",
                "Authorization",
                "Topic"
            ]
        );
        assert_eq!(header(request, "TTL"), Some("86400"));
        assert_eq!(header(request, "Urgency"), Some("normal"));
        assert_eq!(header(request, "Content-Encoding"), Some("aes128gcm"));
        assert_eq!(
            header(request, "Content-Type"),
            Some("application/octet-stream")
        );
        assert_eq!(header(request, "Topic"), Some(topic.as_str()));
        let authorization = header(request, "Authorization").unwrap();
        let token = authorization
            .strip_prefix("vapid t=")
            .and_then(|rest| rest.split_once(", k="))
            .unwrap();
        assert_eq!(token.1, params["vapid"]["publicKey"].as_str().unwrap());
        let claims: Value =
            serde_json::from_slice(&unb64(token.0.split('.').nth(1).unwrap()).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://fcm.googleapis.com");
        assert_eq!(
            claims["sub"], DEFAULT_SUBJECT,
            "only https: and mailto: subjects are passed on"
        );
        let exp = claims["exp"].as_u64().unwrap();
        let now = now_ms() / 1000;
        assert!(exp > now + TOKEN_SECONDS - 60 && exp <= now + TOKEN_SECONDS);
        assert_eq!(
            browser.read(&request.body),
            json!({ "v": 1, "kind": "task", "lang": "en", "body": "12 cards due" })
        );
        let _ = std::fs::remove_dir_all(home.dir());
    }

    #[tokio::test]
    async fn a_browser_that_is_connected_is_not_pushed() {
        let home = home("connected");
        let (push, outbox) = Push::fake(&[]);
        let (here, away) = (Browser::new(1), Browser::new(2));
        let endpoint = |n: u8| format!("https://fcm.googleapis.com/fcm/send/{n}");
        push.subscribe(
            &home,
            "a.example",
            "key-here",
            &here.subscription(&endpoint(1)),
        )
        .unwrap();
        push.subscribe(
            &home,
            "a.example",
            "key-away",
            &away.subscription(&endpoint(2)),
        )
        .unwrap();
        push.subscribe(
            &home,
            "b.example",
            "key-other",
            &away.subscription(&endpoint(3)),
        )
        .unwrap();
        let connected = HashSet::from(["key-here".to_string()]);
        let said = |_: &str| json!({ "kind": "task" });
        assert_eq!(
            push.announce(&home, "a.example", &connected, None, &said)
                .await,
            1
        );
        {
            let sent = outbox.sent.lock().unwrap();
            assert_eq!(
                sent.len(),
                1,
                "not the connected browser, not another app's"
            );
            assert_eq!(sent[0].endpoint, endpoint(2));
            assert!(header(&sent[0], "Topic").is_none());
            assert_eq!(away.read(&sent[0].body), json!({ "kind": "task" }));
        }
        // A test message ignores that: it goes to the asking browser's own.
        let tested = push
            .test(
                &home,
                "a.example",
                "key-here",
                &Value::Null,
                json!({ "kind": "test" }),
            )
            .await
            .unwrap();
        assert_eq!(tested, json!({ "sent": 1, "failed": [] }));
        assert_eq!(outbox.sent.lock().unwrap()[1].endpoint, endpoint(1));
        let other = push
            .test(
                &home,
                "a.example",
                "key-here",
                &json!({ "endpoint": endpoint(2) }),
                json!({}),
            )
            .await;
        assert_eq!(
            other.unwrap_err().0,
            INVALID_PARAMS,
            "not another browser's"
        );
        let _ = std::fs::remove_dir_all(home.dir());
    }

    #[tokio::test]
    async fn a_subscription_that_ended_is_forgotten_and_a_failure_tried_once_more() {
        let home = home("gone");
        let (push, outbox) = Push::fake(&[]);
        let browser = Browser::new(4);
        let endpoint = |n: u8| format!("https://fcm.googleapis.com/fcm/send/{n}");
        push.subscribe(
            &home,
            "a.example",
            "key-1",
            &browser.subscription(&endpoint(1)),
        )
        .unwrap();
        let none = HashSet::new();
        let said = |_: &str| json!({ "kind": "task" });

        // 500, then 201: it arrived at the second try.
        outbox.answers.lock().unwrap().extend([Ok(500), Ok(201)]);
        assert_eq!(
            push.announce(&home, "a.example", &none, None, &said).await,
            1
        );
        assert_eq!(outbox.sent.lock().unwrap().len(), 2);
        // Twice no answer: given up, the subscription stays.
        outbox
            .answers
            .lock()
            .unwrap()
            .extend([Err("no route".to_string()), Ok(503)]);
        assert_eq!(
            push.announce(&home, "a.example", &none, None, &said).await,
            0
        );
        assert_eq!(outbox.sent.lock().unwrap().len(), 4);
        assert_eq!(push.load(&home).len(), 1);

        // What a test tells the page: the host and the status, never the address.
        outbox.answers.lock().unwrap().push_back(Ok(403));
        let tested = push
            .test(&home, "a.example", "key-1", &Value::Null, json!({}))
            .await
            .unwrap();
        assert_eq!(
            tested,
            json!({ "sent": 0, "failed": [{ "endpoint": "fcm.googleapis.com", "status": 403, "error": "the push service answered 403" }] })
        );

        // 410: forgotten, and not tried again.
        outbox.answers.lock().unwrap().push_back(Ok(410));
        assert_eq!(
            push.announce(&home, "a.example", &none, None, &said).await,
            0
        );
        assert_eq!(outbox.sent.lock().unwrap().len(), 6);
        assert!(push.load(&home).is_empty());
        // 404 on a test: the same.
        push.subscribe(
            &home,
            "a.example",
            "key-1",
            &browser.subscription(&endpoint(2)),
        )
        .unwrap();
        outbox.answers.lock().unwrap().push_back(Ok(404));
        let tested = push
            .test(&home, "a.example", "key-1", &Value::Null, json!({}))
            .await
            .unwrap();
        assert_eq!(tested["failed"][0]["status"], 404);
        assert!(push.load(&home).is_empty());
        let _ = std::fs::remove_dir_all(home.dir());
    }

    #[test]
    fn a_long_body_is_cut_to_fit() {
        let message = json!({ "kind": "task", "title": "T", "body": "长".repeat(4000) });
        let bytes = fit(message);
        assert!(bytes.len() <= MAX_PLAINTEXT);
        let cut: Value = serde_json::from_slice(&bytes).unwrap();
        let body = cut["body"].as_str().unwrap();
        assert!(body.ends_with('…') && body.chars().count() > 900);
        assert_eq!(cut["title"], "T");
        let short = json!({ "body": "fine" });
        assert_eq!(fit(short.clone()), short.to_string().into_bytes());
    }
}
