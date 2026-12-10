//! Signing in with sub3 (`docs/DESIGN.md` §14).
//!
//! A device may have an owner: the wallet address that signed in on this
//! computer (`webacp login`). Pages then connect as that address instead of
//! with a pairing code, and the device lets one in only after checking the
//! owner's own wallet signature over a sub3 sign-in message that names the
//! page's origin and the page's browser key ("let the key it keeps in this
//! browser act for you there until …", sub3 spec §2.8). Neither the relay
//! nor sub3 can make that signature.
//!
//! Files in the webacp home: `account.json` (the owner), `grants.json` (the
//! browser keys the owner let in, checked once and remembered until they
//! expire), `revoked.json` (keys and "everything signed before").

use std::path::Path;
use std::time::Duration;

use anyhow::{Context as _, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha3::{Digest as _, Keccak256};

use crate::home::{Home, now_ms};

/// A key may act for the owner for at most this long (sub3 `KEY_LIFETIME`).
pub const KEY_LIFETIME_S: u64 = 30 * 24 * 60 * 60;
/// Clocks may differ by this much.
const SKEW_S: u64 = 5 * 60;
/// A sign-in on this computer must be this fresh.
const LOGIN_AGE_S: u64 = 10 * 60;

/// Which sub3 the device trusts: its sign-in pages and the chain its smart
/// accounts live on. Production unless `[account]` in the config says
/// otherwise (for tests and the sandbox).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Sub3 {
    /// `https://sub3.dev`, or `https://sub3.dev/sandbox`.
    pub base: String,
    /// The messages' `domain` (the host of `base`).
    pub domain: String,
    /// The messages' `URI` (`{base}/login`).
    pub login: String,
    pub chain_id: u64,
    /// A JSON-RPC endpoint of that chain, for smart accounts' signatures.
    pub rpc: String,
}

/// `[account]` in config.toml.
#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountConfig {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub3: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chain_id: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rpc: Option<String>,
}

impl Sub3 {
    pub fn production() -> Sub3 {
        Sub3::at("https://sub3.dev", 5042, "https://rpc.mainnet.arc.io")
    }

    fn at(base: &str, chain_id: u64, rpc: &str) -> Sub3 {
        let base = base.trim_end_matches('/').to_string();
        let host = base
            .split_once("://")
            .map_or(base.as_str(), |(_, rest)| rest);
        let domain = host.split('/').next().unwrap_or(host).to_string();
        Sub3 {
            login: format!("{base}/login"),
            base,
            domain,
            chain_id,
            rpc: rpc.to_string(),
        }
    }

    pub fn from_config(config: &AccountConfig) -> Sub3 {
        let production = Sub3::production();
        match &config.sub3 {
            None => production,
            Some(base) => Sub3::at(
                base,
                config.chain_id.unwrap_or(production.chain_id),
                config.rpc.as_deref().unwrap_or(&production.rpc),
            ),
        }
    }
}

// --- the sign-in message (sub3 server/src/api/auth.rs, byte for byte) ---

/// A sign-in message, split into its fields.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignIn {
    pub domain: String,
    /// As written: EIP-55 checksummed.
    pub address: String,
    pub statement: String,
    pub uri: String,
    pub chain_id: u64,
    pub nonce: String,
    pub issued_at: String,
    pub expiration: Option<String>,
    pub resources: Vec<String>,
}

impl SignIn {
    /// The site signed in to: the first resource.
    pub fn audience(&self) -> &str {
        self.resources.first().map_or("", String::as_str)
    }

    /// The browser key the owner let act for them (`ed25519:` stripped), if any.
    pub fn key(&self) -> Option<&str> {
        self.resources.get(1)?.strip_prefix("urn:sub3:key:ed25519:")
    }

    /// The lowercase address.
    pub fn owner(&self) -> String {
        self.address.to_ascii_lowercase()
    }

    /// The message as sub3 writes it for these fields.
    pub fn text(&self) -> String {
        let mut lines = vec![
            format!(
                "{} wants you to sign in with your Ethereum account:",
                self.domain
            ),
            self.address.clone(),
            String::new(),
            self.statement.clone(),
            String::new(),
            format!("URI: {}", self.uri),
            "Version: 1".into(),
            format!("Chain ID: {}", self.chain_id),
            format!("Nonce: {}", self.nonce),
            format!("Issued At: {}", self.issued_at),
        ];
        if let Some(expiration) = &self.expiration {
            lines.push(format!("Expiration Time: {expiration}"));
        }
        lines.push("Resources:".into());
        lines.extend(self.resources.iter().map(|r| format!("- {r}")));
        lines.join("\n")
    }
}

/// Split a message; `None` unless it is exactly in sub3's form (written back
/// from its fields, it is the same text) and its statement is one of sub3's
/// two: a plain sign-in, or one that lets a browser key act for the user.
pub fn parse(text: &str) -> Option<SignIn> {
    let mut lines = text.split('\n');
    let domain = lines
        .next()?
        .strip_suffix(" wants you to sign in with your Ethereum account:")?
        .to_string();
    let address = lines.next()?.to_string();
    if !lines.next()?.is_empty() {
        return None;
    }
    let statement = lines.next()?.to_string();
    if !lines.next()?.is_empty() {
        return None;
    }
    let field = |line: Option<&str>, name: &str| line?.strip_prefix(name).map(str::to_string);
    let uri = field(lines.next(), "URI: ")?;
    if lines.next()? != "Version: 1" {
        return None;
    }
    let chain_id = field(lines.next(), "Chain ID: ")?.parse().ok()?;
    let nonce = field(lines.next(), "Nonce: ")?;
    let issued_at = field(lines.next(), "Issued At: ")?;
    let mut next = lines.next()?;
    let expiration = match next.strip_prefix("Expiration Time: ") {
        Some(e) => {
            let e = e.to_string();
            next = lines.next()?;
            Some(e)
        }
        None => None,
    };
    if next != "Resources:" {
        return None;
    }
    let resources: Vec<String> = lines
        .map(|l| l.strip_prefix("- ").map(str::to_string))
        .collect::<Option<_>>()?;
    let sign_in = SignIn {
        domain,
        address,
        statement,
        uri,
        chain_id,
        nonce,
        issued_at,
        expiration,
        resources,
    };
    let audience = sign_in.audience();
    let expected_statement = match (&sign_in.expiration, sign_in.resources.len()) {
        (None, 1) => format!("Sign in to {audience} with sub3."),
        (Some(until), 2) if sign_in.key().is_some() => format!(
            "Sign in to {audience} with sub3, and let the key it keeps in this browser act for you there until {until}."
        ),
        _ => return None,
    };
    let checksummed =
        checksum(&sign_in.address.to_ascii_lowercase()).filter(|c| *c == sign_in.address);
    let ok = checksummed.is_some()
        && sign_in.statement == expected_statement
        && is_origin(audience)
        && sign_in.key().is_none_or(webacp_proto::auth::valid_key)
        && time(&sign_in.issued_at).is_some()
        && sign_in
            .expiration
            .as_deref()
            .is_none_or(|e| time(e).is_some())
        && sign_in.text() == text;
    ok.then_some(sign_in)
}

/// `scheme://host[:port]`, http(s), lowercase, no path.
fn is_origin(text: &str) -> bool {
    let Some((scheme, rest)) = text.split_once("://") else {
        return false;
    };
    (scheme == "https" || scheme == "http")
        && !rest.is_empty()
        && rest
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"-.:[]".contains(&b))
}

/// The EIP-55 form of a lowercase `0x` address.
pub fn checksum(lower: &str) -> Option<String> {
    let hex = lower.strip_prefix("0x")?;
    if hex.len() != 40
        || !hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return None;
    }
    let hash = Keccak256::digest(hex.as_bytes());
    let mut out = String::from("0x");
    for (i, c) in hex.chars().enumerate() {
        let nibble = (hash[i / 2] >> (if i % 2 == 0 { 4 } else { 0 })) & 0xf;
        out.push(if c.is_ascii_alphabetic() && nibble >= 8 {
            c.to_ascii_uppercase()
        } else {
            c
        });
    }
    Some(out)
}

/// `2026-10-27T15:06:40Z` (whole seconds, UTC, as sub3 writes it) → Unix seconds.
pub fn time(text: &str) -> Option<u64> {
    let b = text.as_bytes();
    if b.len() != 20
        || b[4] != b'-'
        || b[7] != b'-'
        || b[10] != b'T'
        || b[13] != b':'
        || b[16] != b':'
        || b[19] != b'Z'
    {
        return None;
    }
    let n = |r: std::ops::Range<usize>| text.get(r)?.parse::<i64>().ok();
    let (year, month, day, hour, minute, second) = (
        n(0..4)?,
        n(5..7)?,
        n(8..10)?,
        n(11..13)?,
        n(14..16)?,
        n(17..19)?,
    );
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    u64::try_from(days * 86_400 + hour * 3600 + minute * 60 + second).ok()
}

// --- wallet signatures ---

/// The EIP-191 hash a wallet signs with `personal_sign`.
pub fn signed_hash(message: &str) -> [u8; 32] {
    let mut hasher = Keccak256::new();
    hasher.update(format!("\x19Ethereum Signed Message:\n{}", message.len()).as_bytes());
    hasher.update(message.as_bytes());
    hasher.finalize().into()
}

/// The address that made a 65-byte signature over `hash`, if it is an
/// ordinary wallet's.
pub fn recover(hash: &[u8; 32], signature: &[u8]) -> Option<String> {
    use k256::ecdsa::{RecoveryId, Signature, VerifyingKey};
    if signature.len() != 65 {
        return None;
    }
    let v = match signature[64] {
        27 | 28 => signature[64] - 27,
        0 | 1 => signature[64],
        _ => return None,
    };
    let sig = Signature::from_slice(&signature[..64]).ok()?;
    let key = VerifyingKey::recover_from_prehash(hash, &sig, RecoveryId::from_byte(v)?).ok()?;
    let point = key.to_encoded_point(false);
    let digest = Keccak256::digest(&point.as_bytes()[1..]);
    Some(format!("0x{}", hex(&digest[12..])))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<Vec<u8>> {
    let text = text.strip_prefix("0x").unwrap_or(text);
    if !text.len().is_multiple_of(2) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(text.get(i..i + 2)?, 16).ok())
        .collect()
}

/// The ERC-6492 suffix (`0x6492` sixteen times).
const ERC6492_SUFFIX: [u8; 32] = [
    0x64, 0x92, 0x64, 0x92, 0x64, 0x92, 0x64, 0x92, 0x64, 0x92, 0x64, 0x92, 0x64, 0x92, 0x64, 0x92,
    0x64, 0x92, 0x64, 0x92, 0x64, 0x92, 0x64, 0x92, 0x64, 0x92, 0x64, 0x92, 0x64, 0x92, 0x64, 0x92,
];

/// The ERC-6492 reference validator's creation code, exactly as viem ships it
/// (and sub3 uses it): run as an `eth_call` with no `to`, it deploys the
/// account in the call's own state if needed and asks it (ERC-1271).
const ERC6492_VALIDATOR: &str = include_str!("erc6492-validator.hex");

fn word(bytes: &[u8]) -> [u8; 32] {
    let mut w = [0u8; 32];
    w[32 - bytes.len()..].copy_from_slice(bytes);
    w
}

/// `bytes` ABI-encoded as a tail: its length, then the bytes padded to 32.
fn abi_bytes(bytes: &[u8]) -> Vec<u8> {
    let mut out = word(&(bytes.len() as u64).to_be_bytes()).to_vec();
    out.extend_from_slice(bytes);
    out.resize(32 + bytes.len().div_ceil(32) * 32, 0);
    out
}

/// Whether `address` (lowercase) signed `message`: an ordinary wallet's
/// signature is checked here; a smart account's (ERC-1271, or ERC-6492 for
/// one not deployed yet) with one read-only call to the chain.
pub async fn signature_ok(
    sub3: &Sub3,
    address: &str,
    message: &str,
    signature: &str,
) -> anyhow::Result<bool> {
    let hash = signed_hash(message);
    let Some(sig) = unhex(signature) else {
        return Ok(false);
    };
    if recover(&hash, &sig).as_deref() == Some(address) {
        return Ok(true);
    }
    let account = unhex(address)
        .filter(|a| a.len() == 20)
        .context("not an address")?;
    let (to, data) = if sig.len() > 32 && sig[sig.len() - 32..] == ERC6492_SUFFIX {
        let mut data = unhex(ERC6492_VALIDATOR.trim()).context("the ERC-6492 validator")?;
        data.extend_from_slice(&word(&account));
        data.extend_from_slice(&hash);
        data.extend_from_slice(&word(&[0x60]));
        data.extend(abi_bytes(&sig));
        (None, data)
    } else {
        // isValidSignature(bytes32,bytes)
        let mut data = vec![0x16, 0x26, 0xba, 0x7e];
        data.extend_from_slice(&hash);
        data.extend_from_slice(&word(&[0x40]));
        data.extend(abi_bytes(&sig));
        (Some(address.to_string()), data)
    };
    let mut call = json!({ "data": format!("0x{}", hex(&data)) });
    if let Some(to) = to.as_ref() {
        call["to"] = json!(to);
    }
    let request =
        json!({ "jsonrpc": "2.0", "id": 1, "method": "eth_call", "params": [call, "latest"] });
    let answer: Value = reqwest::Client::new()
        .post(&sub3.rpc)
        .json(&request)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .context("asking the chain about a smart account's signature")?
        .json()
        .await?;
    if answer.get("error").is_some() {
        // A call that reverts: not a valid signature (or no account there).
        return Ok(false);
    }
    let result = answer["result"]
        .as_str()
        .and_then(unhex)
        .unwrap_or_default();
    Ok(if to.is_none() {
        matches!(result.split_last(), Some((1, rest)) if rest.iter().all(|b| *b == 0))
    } else {
        result.len() >= 4 && result[..4] == [0x16, 0x26, 0xba, 0x7e]
    })
}

// --- what is kept ---

/// `account.json`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Owner {
    /// Lowercase `0x` address.
    pub owner: String,
    /// Unix ms.
    pub since: u64,
    /// Which sub3 it signed in with.
    pub sub3: String,
    /// The sub3 token of that sign-in, until the relay has been told.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
}

/// A browser key the owner let in, as `grants.json` keeps it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Grant {
    pub key: String,
    pub origin: String,
    pub owner: String,
    /// Unix ms: when the owner signed, until when it holds.
    pub issued: u64,
    pub expires: u64,
    /// What the page says it is (unchecked; for the list only).
    #[serde(default)]
    pub label: String,
    pub first_used: u64,
    pub last_used: u64,
}

/// `revoked.json`.
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Revoked {
    /// Key → until when it is refused (Unix ms; past its last grant's end).
    #[serde(default)]
    pub keys: std::collections::BTreeMap<String, u64>,
    /// Grants signed before this (Unix ms) no longer count.
    #[serde(default)]
    pub before: u64,
}

fn read<T: for<'de> Deserialize<'de> + Default>(path: &Path) -> anyhow::Result<T> {
    match std::fs::read_to_string(path) {
        Ok(text) => {
            serde_json::from_str(&text).with_context(|| format!("reading {}", path.display()))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
    }
}

impl Home {
    pub fn owner(&self) -> anyhow::Result<Option<Owner>> {
        read(&self.dir().join("account.json"))
    }

    pub fn save_owner(&self, owner: Option<&Owner>) -> anyhow::Result<()> {
        let path = self.dir().join("account.json");
        match owner {
            Some(owner) => {
                self.write_private_file("account.json", &serde_json::to_string_pretty(owner)?)
            }
            None => match std::fs::remove_file(&path) {
                Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.into()),
                _ => Ok(()),
            },
        }
    }

    pub fn grants(&self) -> anyhow::Result<Vec<Grant>> {
        read(&self.dir().join("grants.json"))
    }

    pub fn save_grants(&self, grants: &[Grant]) -> anyhow::Result<()> {
        self.write_private_file("grants.json", &serde_json::to_string_pretty(grants)?)
    }

    pub fn revoked(&self) -> anyhow::Result<Revoked> {
        read(&self.dir().join("revoked.json"))
    }

    pub fn save_revoked(&self, revoked: &Revoked) -> anyhow::Result<()> {
        self.write_private_file("revoked.json", &serde_json::to_string_pretty(revoked)?)
    }
}

/// Why a page's grant is refused, in words for the page.
pub type Refused = String;

/// Check a grant a page sent (`{message, signature}`) for the channel of
/// `origin` and browser `key`. A key already checked and remembered is let in
/// without asking the chain again. On success the grant is remembered (or its
/// last use updated); the bool says whether the key is new to this device.
pub async fn admit(
    home: &Home,
    sub3: &Sub3,
    origin: &str,
    key: &str,
    grant: Option<&Value>,
    label: &str,
) -> Result<(Grant, bool), Refused> {
    let owner = home
        .owner()
        .ok()
        .flatten()
        .ok_or("This computer has no owner: run `webacp login` on it")?;
    let now = now_ms();
    let revoked = home.revoked().unwrap_or_default();
    if revoked.keys.get(key).is_some_and(|until| *until > now) {
        return Err(
            "This browser's permission was revoked: sign in again from a new browser key".into(),
        );
    }
    let mut grants = home.grants().unwrap_or_default();
    grants.retain(|g| g.expires > now && g.owner == owner.owner);
    let known = grants
        .iter()
        .position(|g| g.key == key && g.origin == origin && g.issued >= revoked.before);
    let (index, new) = match (known, grant) {
        // A newer signature replaces a remembered one (it may last longer).
        (_, Some(grant)) => {
            let checked = check(sub3, &owner.owner, origin, key, grant, &revoked).await?;
            let first_used = known.map_or(now, |i| grants[i].first_used);
            if let Some(i) = known {
                grants.remove(i);
            }
            grants.push(Grant {
                label: label.chars().take(80).collect(),
                first_used,
                last_used: now,
                ..checked
            });
            (grants.len() - 1, known.is_none())
        }
        (Some(i), None) => (i, false),
        (None, None) => return Err("Sign in with sub3 to use this computer's agents".into()),
    };
    grants[index].last_used = now;
    let grant = grants[index].clone();
    home.save_grants(&grants)
        .map_err(|e| format!("Could not keep the permission: {e}"))?;
    Ok((grant, new))
}

/// Every check of §14.3 on one `{message, signature}`.
async fn check(
    sub3: &Sub3,
    owner: &str,
    origin: &str,
    key: &str,
    grant: &Value,
    revoked: &Revoked,
) -> Result<Grant, Refused> {
    let message = grant["message"]
        .as_str()
        .ok_or("The sign-in has no message")?;
    let signature = grant["signature"]
        .as_str()
        .ok_or("The sign-in has no signature")?;
    let sign_in = parse(message).ok_or("The sign-in message is not one sub3 writes")?;
    if sign_in.domain != sub3.domain
        || sign_in.uri != sub3.login
        || sign_in.chain_id != sub3.chain_id
    {
        return Err(format!("The sign-in is not from {}", sub3.base));
    }
    if sign_in.owner() != owner {
        return Err("The sign-in is not from this computer's owner".into());
    }
    if sign_in.audience() != origin {
        return Err("The sign-in is for another website".into());
    }
    if sign_in.key() != Some(key) {
        return Err("The sign-in does not let this browser's key act for you".into());
    }
    let issued = time(&sign_in.issued_at).unwrap_or(u64::MAX);
    let expires = sign_in.expiration.as_deref().and_then(time).unwrap_or(0);
    let now = now_ms() / 1000;
    if issued > now + SKEW_S || expires <= now || expires > issued + KEY_LIFETIME_S {
        return Err("The sign-in has expired (or is not valid yet): sign in again".into());
    }
    if issued * 1000 < revoked.before {
        return Err("Sign-ins from before a revocation no longer count: sign in again".into());
    }
    match signature_ok(sub3, owner, message, signature).await {
        Ok(true) => {}
        Ok(false) => return Err("The signature is not the owner's".into()),
        Err(e) => return Err(format!("Could not check the signature: {e:#}")),
    }
    Ok(Grant {
        key: key.to_string(),
        origin: origin.to_string(),
        owner: owner.to_string(),
        issued: issued * 1000,
        expires: expires * 1000,
        label: String::new(),
        first_used: 0,
        last_used: 0,
    })
}

/// Refuse `key` from now on (and forget its grant).
pub fn revoke_key(home: &Home, key: &str) -> anyhow::Result<bool> {
    let mut grants = home.grants()?;
    let before = grants.len();
    grants.retain(|g| g.key != key);
    home.save_grants(&grants)?;
    let mut revoked = home.revoked()?;
    let now = now_ms();
    revoked.keys.retain(|_, until| *until > now);
    revoked
        .keys
        .insert(key.to_string(), now + (KEY_LIFETIME_S + SKEW_S) * 1000);
    home.save_revoked(&revoked)?;
    Ok(grants.len() != before)
}

/// Every grant signed before `before` (Unix ms) stops counting.
pub fn revoke_before(home: &Home, before: u64) -> anyhow::Result<usize> {
    let before = before.min(now_ms());
    let mut grants = home.grants()?;
    let count = grants.len();
    grants.retain(|g| g.issued >= before);
    home.save_grants(&grants)?;
    let mut revoked = home.revoked()?;
    revoked.before = revoked.before.max(before);
    home.save_revoked(&revoked)?;
    Ok(count - grants.len())
}

// --- signing in on this computer ---

const CALLBACK_PAGE: &str = r##"<!doctype html><meta charset="utf-8"><title>webacp</title>
<body style="font:16px system-ui;max-width:32em;margin:15vh auto;padding:0 1em">
<p id="m">…</p>
<script>
const h = location.hash; history.replaceState(null, "", location.pathname);
const say = (t) => (document.getElementById("m").textContent = t);
if (h.startsWith("#sub3=")) {
  fetch("/result", { method: "POST", body: h.slice(6) })
    .then((r) => r.text()).then(say, () => say("webacp stopped waiting. Run `webacp login` again."));
} else say("Sign-in cancelled. You can close this tab.");
</script>"##;

/// Sign in on this computer: open sub3's page in the browser, wait for the
/// result on a loopback address, check the signature here, keep the owner.
/// Returns the owner and the sub3 token (for telling the relay).
pub async fn login(home: &Home, sub3: &Sub3) -> anyhow::Result<(Owner, String)> {
    use axum::Router;
    use axum::routing::{get, post};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .context("opening a local address for the sign-in")?;
    let origin = format!("http://127.0.0.1:{}", listener.local_addr()?.port());
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(1);
    let app = Router::new()
        .route(
            "/callback",
            get(|| async { axum::response::Html(CALLBACK_PAGE) }),
        )
        .route(
            "/result",
            post(move |body: String| {
                let tx = tx.clone();
                async move {
                    let _ = tx.send(body).await;
                    "Signed in. You can close this tab and go back to the terminal."
                }
            }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    let url = format!(
        "{}/login?lang=auto&return={}",
        sub3.base,
        urlencode(&format!("{origin}/callback"))
    );
    eprintln!("  Sign in with your wallet in the browser:\n  {url}\n");
    open_in_browser(&url);
    let body = tokio::time::timeout(Duration::from_secs(15 * 60), rx.recv())
        .await
        .context("no sign-in within 15 minutes")?
        .context("the sign-in page went away")?;
    server.abort();

    let bytes =
        webacp_proto::auth::unb64(body.trim()).context("the sign-in result is not base64url")?;
    let result: Value = serde_json::from_slice(&bytes).context("the sign-in result is not JSON")?;
    let message = result["siwe"]["message"]
        .as_str()
        .context("the sign-in result has no signed message")?;
    let signature = result["siwe"]["signature"]
        .as_str()
        .context("the sign-in result has no signature")?;
    let token = result["token"]
        .as_str()
        .context("the sign-in result has no token")?
        .to_string();
    let sign_in = parse(message).context("the signed message is not one sub3 writes")?;
    if sign_in.domain != sub3.domain
        || sign_in.uri != sub3.login
        || sign_in.chain_id != sub3.chain_id
    {
        bail!("the sign-in is not from {}", sub3.base);
    }
    if sign_in.audience() != origin || sign_in.key().is_some() {
        bail!("the sign-in was not made for this computer");
    }
    let issued = time(&sign_in.issued_at).unwrap_or(0);
    let now = now_ms() / 1000;
    if issued + LOGIN_AGE_S < now || issued > now + SKEW_S {
        bail!("the sign-in is too old: run `webacp login` again");
    }
    let owner = sign_in.owner();
    if !signature_ok(sub3, &owner, message, signature).await? {
        bail!("the signature is not that wallet's");
    }
    let record = Owner {
        owner,
        since: now_ms(),
        sub3: sub3.base.clone(),
        token: Some(token.clone()),
    };
    // A new owner: what the old one allowed goes.
    if home.owner()?.is_some_and(|o| o.owner != record.owner) {
        home.save_grants(&[])?;
        home.save_revoked(&Revoked::default())?;
    }
    home.save_owner(Some(&record))?;
    Ok((record, token))
}

fn urlencode(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Best effort: the URL is printed as well. `WEBACP_NO_BROWSER` (a
/// computer without a desktop, tests): print only.
fn open_in_browser(url: &str) {
    if std::env::var_os("WEBACP_NO_BROWSER").is_some() {
        return;
    }
    let (program, args): (&str, Vec<&str>) = if cfg!(target_os = "macos") {
        ("open", vec![url])
    } else if cfg!(windows) {
        ("cmd", vec!["/C", "start", "", url])
    } else {
        ("xdg-open", vec![url])
    };
    let _ = std::process::Command::new(program)
        .args(args)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();
}

/// Tell the relay whose this device is (`owner` with the token of its
/// sign-in), or that it is nobody's (`None`).
pub async fn tell_relay(
    relay: &str,
    identity: &crate::home::Identity,
    name: &str,
    owner: Option<(&str, &str)>,
) -> anyhow::Result<Value> {
    let ts = now_ms();
    let claimed = owner.map_or("", |(o, _)| o);
    let sig = identity.sign(&webacp_proto::auth::owner_text(
        &identity.device,
        claimed,
        ts,
    ));
    let body = json!({ "device": identity.device, "pub": identity.public, "token": owner.map(|(_, t)| t), "name": name, "ts": ts, "sig": sig });
    let response = reqwest::Client::new()
        .post(format!("{}/v1/owner", crate::home::http_base(relay)))
        .json(&body)
        .timeout(Duration::from_secs(20))
        .send()
        .await
        .context("reaching the relay")?;
    let status = response.status();
    let answer: Value = response.json().await.unwrap_or(Value::Null);
    if !status.is_success() {
        bail!(
            "the relay refused: {}",
            answer["error"].as_str().unwrap_or(status.as_str())
        );
    }
    Ok(answer)
}

/// The owner's account as the relay sees it (free week, membership).
pub async fn relay_status(relay: &str, identity: &crate::home::Identity) -> anyhow::Result<Value> {
    let ts = now_ms();
    let sig = identity.sign(&webacp_proto::auth::account_text(&identity.device, ts));
    let url = format!(
        "{}/v1/account?device={}&pub={}&ts={ts}&sig={sig}",
        crate::home::http_base(relay),
        identity.device,
        identity.public
    );
    Ok(reqwest::Client::new()
        .get(url)
        .timeout(Duration::from_secs(15))
        .send()
        .await?
        .json()
        .await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    const KEY: &str = "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM";

    fn wallet() -> (k256::ecdsa::SigningKey, String) {
        let key = k256::ecdsa::SigningKey::from_bytes(&[0x11u8; 32].into()).unwrap();
        let point = key.verifying_key().to_encoded_point(false);
        let address = format!(
            "0x{}",
            hex(&Keccak256::digest(&point.as_bytes()[1..])[12..])
        );
        (key, address)
    }

    fn sign(key: &k256::ecdsa::SigningKey, message: &str) -> String {
        let (sig, id) = key.sign_prehash_recoverable(&signed_hash(message)).unwrap();
        let mut bytes = sig.to_bytes().to_vec();
        bytes.push(27 + id.to_byte());
        format!("0x{}", hex(&bytes))
    }

    fn grant_message(address: &str, origin: &str, key: &str, issued: &str, until: &str) -> String {
        SignIn {
            domain: "sub3.dev".into(),
            address: checksum(address).unwrap(),
            statement: format!("Sign in to {origin} with sub3, and let the key it keeps in this browser act for you there until {until}."),
            uri: "https://sub3.dev/login".into(),
            chain_id: 5042,
            nonce: "n".repeat(64),
            issued_at: issued.into(),
            expiration: Some(until.into()),
            resources: vec![origin.into(), format!("urn:sub3:key:ed25519:{key}")],
        }
        .text()
    }

    #[test]
    fn checksums_match_eip55() {
        // EIP-55's own examples.
        for a in [
            "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
            "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359",
            "0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB",
        ] {
            assert_eq!(checksum(&a.to_ascii_lowercase()).as_deref(), Some(a));
        }
        assert_eq!(checksum("0x12"), None);
    }

    #[test]
    fn times() {
        assert_eq!(time("2026-10-27T15:06:40Z"), Some(1_793_113_600));
        assert_eq!(time("2026-10-27T15:06:40.000Z"), None);
        assert_eq!(time("2026-10-27T23:06:40+08:00"), None);
    }

    #[test]
    fn messages_are_sub3s_exactly() {
        let (_, address) = wallet();
        let text = grant_message(
            &address,
            "https://app.example",
            KEY,
            "2026-10-27T15:06:40Z",
            "2026-11-26T15:06:40Z",
        );
        // The same text sub3's own test builds (server/src/api/auth.rs a_key_the_site_keeps).
        assert!(text.contains("\n\nSign in to https://app.example with sub3, and let the key it keeps in this browser act for you there until 2026-11-26T15:06:40Z.\n\nURI: https://sub3.dev/login\nVersion: 1\nChain ID: 5042\n"));
        let sign_in = parse(&text).unwrap();
        assert_eq!(sign_in.key(), Some(KEY));
        assert_eq!(sign_in.audience(), "https://app.example");
        assert_eq!(sign_in.owner(), address);
        // Any other words, an extra line, a second key, a lowercase address: not sub3's.
        assert!(parse(&text.replace("act for you there", "act for you everywhere")).is_none());
        assert!(parse(&format!("{text}\n")).is_none());
        assert!(parse(&format!("{text}\n- urn:sub3:key:ed25519:{KEY}")).is_none());
        assert!(parse(&text.replace(&checksum(&address).unwrap(), &address)).is_none());
        assert!(parse(&text.replace("Expiration Time: 2026-11-26T15:06:40Z\n", "")).is_none());
        // A plain sign-in parses, and has no key.
        let plain = SignIn {
            statement: "Sign in to http://127.0.0.1:5000 with sub3.".into(),
            expiration: None,
            resources: vec!["http://127.0.0.1:5000".into()],
            ..sign_in.clone()
        }
        .text();
        assert_eq!(parse(&plain).unwrap().key(), None);
        // A plain statement cannot carry a key.
        assert!(parse(&format!("{plain}\n- urn:sub3:key:ed25519:{KEY}")).is_none());
    }

    #[test]
    fn ordinary_wallet_signatures() {
        let (key, address) = wallet();
        let message = "hello";
        let signature = sign(&key, message);
        assert_eq!(
            recover(&signed_hash(message), &unhex(&signature).unwrap()).as_deref(),
            Some(address.as_str())
        );
        assert_ne!(
            recover(&signed_hash("other"), &unhex(&signature).unwrap()).as_deref(),
            Some(address.as_str())
        );
    }

    fn temp_home(name: &str) -> Home {
        let dir =
            std::env::temp_dir().join(format!("webacp-account-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Home::at(dir)
    }

    fn format_time(seconds: u64) -> String {
        // Inverse of `time` for the tests (via the civil-from-days algorithm).
        let days = (seconds / 86_400) as i64;
        let rem = seconds % 86_400;
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let day = doy - (153 * mp + 2) / 5 + 1;
        let month = if mp < 10 { mp + 3 } else { mp - 9 };
        let year = yoe + era * 400 + i64::from(month <= 2);
        format!(
            "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
            rem / 3600,
            rem / 60 % 60,
            rem % 60
        )
    }

    #[tokio::test]
    async fn admitting_a_page() {
        let home = temp_home("admit");
        let (wallet_key, address) = wallet();
        let sub3 = Sub3 {
            rpc: "http://127.0.0.1:9".into(),
            ..Sub3::production()
        };
        let origin = "https://app.example";
        let now = now_ms() / 1000;
        let message = grant_message(
            &address,
            origin,
            KEY,
            &format_time(now - 60),
            &format_time(now - 60 + KEY_LIFETIME_S),
        );
        let grant = json!({ "message": message, "signature": sign(&wallet_key, &message) });

        // No owner yet.
        assert!(
            admit(&home, &sub3, origin, KEY, Some(&grant), "")
                .await
                .is_err()
        );
        home.save_owner(Some(&Owner {
            owner: address.clone(),
            since: 0,
            sub3: sub3.base.clone(),
            token: None,
        }))
        .unwrap();

        // Wrong site, wrong key, no grant at all.
        assert!(
            admit(&home, &sub3, "https://evil.example", KEY, Some(&grant), "")
                .await
                .unwrap_err()
                .contains("another website")
        );
        let other_key = "BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ";
        assert!(
            admit(&home, &sub3, origin, other_key, Some(&grant), "")
                .await
                .is_err()
        );
        assert!(admit(&home, &sub3, origin, KEY, None, "").await.is_err());

        // The owner's signature lets the key in; then it is remembered.
        let (g, new) = admit(&home, &sub3, origin, KEY, Some(&grant), "Chrome")
            .await
            .unwrap();
        assert!(new && g.label == "Chrome" && g.owner == address);
        let (_, new) = admit(&home, &sub3, origin, KEY, None, "").await.unwrap();
        assert!(!new);

        // Someone else's wallet, or a forged signature, is refused.
        let stranger = k256::ecdsa::SigningKey::from_bytes(&[0x22u8; 32].into()).unwrap();
        let forged = json!({ "message": message, "signature": sign(&stranger, &message) });
        let home2 = temp_home("admit2");
        home2
            .save_owner(Some(&Owner {
                owner: address.clone(),
                since: 0,
                sub3: sub3.base.clone(),
                token: None,
            }))
            .unwrap();
        // (a stranger's signature is not the owner's; asking the chain fails here, which also refuses)
        assert!(
            admit(&home2, &sub3, origin, KEY, Some(&forged), "")
                .await
                .is_err()
        );

        // Expired, or for longer than sub3 allows.
        let old = grant_message(
            &address,
            origin,
            KEY,
            &format_time(now - KEY_LIFETIME_S - 10),
            &format_time(now - 10),
        );
        let old = json!({ "message": old, "signature": sign(&wallet_key, &old) });
        assert!(
            admit(&home2, &sub3, origin, KEY, Some(&old), "")
                .await
                .unwrap_err()
                .contains("expired")
        );

        // Revoking the key ends it, even with a fresh signature.
        assert!(revoke_key(&home, KEY).unwrap());
        assert!(admit(&home, &sub3, origin, KEY, None, "").await.is_err());
        assert!(
            admit(&home, &sub3, origin, KEY, Some(&grant), "")
                .await
                .unwrap_err()
                .contains("revoked")
        );

        // "Everything before now": an older grant of another key stops counting.
        let message2 = grant_message(
            &address,
            origin,
            other_key,
            &format_time(now - 60),
            &format_time(now - 60 + KEY_LIFETIME_S),
        );
        let grant2 = json!({ "message": message2, "signature": sign(&wallet_key, &message2) });
        admit(&home, &sub3, origin, other_key, Some(&grant2), "")
            .await
            .unwrap();
        assert_eq!(revoke_before(&home, now_ms()).unwrap(), 1);
        assert!(
            admit(&home, &sub3, origin, other_key, Some(&grant2), "")
                .await
                .unwrap_err()
                .contains("revocation")
        );
    }
}
