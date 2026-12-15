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
//! The owner may also make a key for a program of their own (no browser):
//! the same kind of signature, in sub3's third form, a key with a use label
//! ("let its "program-<device id>" key, which may be used outside this
//! browser, act for you there until …"), for this computer only. Such a key connects without an `Origin`, as the app
//! of the origin it was made from (`docs/PROTOCOL.md` §2.10).
//!
//! Files in the webacp home: `account.json` (the owner), `grants.json` (the
//! browser keys the owner let in, checked once and remembered until they
//! expire, and the program keys the owner made), `revoked.json` (keys and
//! "everything signed before").

use std::path::Path;
use std::time::Duration;

use anyhow::{Context as _, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha3::{Digest as _, Keccak256};

use crate::device::home::{Home, now_ms};

/// A key may act for the owner for at most this long (sub3 `KEY_LIFETIME`).
pub const KEY_LIFETIME_S: u64 = 30 * 24 * 60 * 60;
/// A program key may act for the owner for at most this long (a year, and
/// a day for the leap year); never without an end.
pub const PROGRAM_KEY_LIFETIME_S: u64 = 366 * 24 * 60 * 60;
/// Live program keys one origin may have on this computer.
pub const MAX_PROGRAM_KEYS: usize = 20;
/// A program key's name is a label of at most this many characters.
pub const MAX_PROGRAM_NAME: usize = 80;
/// A program key's use label is this followed by the id of the one
/// computer the key is for (`urn:sub3:key-use:program-<device id>`; 8 + 24
/// characters, the most a label may have).
pub const PROGRAM_USE_PREFIX: &str = "program-";

/// The use label a program key for computer `device` is signed with. With
/// the computer in the signed words, one signature makes a key for one
/// computer: a page cannot take it to the owner's other computers.
pub fn program_use(device: &str) -> String {
    format!("{PROGRAM_USE_PREFIX}{device}")
}
/// Clocks may differ by this much.
const SKEW_S: u64 = 5 * 60;
/// A sign-in on this computer, or for a new program key, must be this fresh.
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

/// Which of sub3's sign-ins a message is. A signature for one never passes
/// for another: a browser's permission is not a program's, and the other
/// way round.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Form {
    /// Signing in, no key (`webacp login`).
    Plain,
    /// Letting the key a page keeps in this browser act for the user.
    Browser,
    /// Letting a key with a use label act for the user, a key that may be
    /// used outside the browser ([`SignIn::key_use`]); program keys are the
    /// label `program` (§2.10).
    Use,
}

impl SignIn {
    /// The site signed in to: the first resource.
    pub fn audience(&self) -> &str {
        self.resources.first().map_or("", String::as_str)
    }

    /// The key the owner let act for them (`ed25519:` stripped), if any: a
    /// browser's, or a program's.
    pub fn key(&self) -> Option<&str> {
        self.resources.get(1)?.strip_prefix("urn:sub3:key:ed25519:")
    }

    /// Which sign-in this is (of a message [`parse`] accepted).
    pub fn form(&self) -> Form {
        match self.resources.len() {
            1 => Form::Plain,
            2 => Form::Browser,
            _ => Form::Use,
        }
    }

    /// The use label of a key that may be used outside the browser (the
    /// third resource, `urn:sub3:key-use:` stripped), if any. sub3 gives it
    /// no meaning: whoever relies on the signature requires the label it needs.
    pub fn key_use(&self) -> Option<&str> {
        self.resources.get(2)?.strip_prefix("urn:sub3:key-use:")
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
/// three: a plain sign-in, one that lets a browser key act for the user, or
/// one that lets a key with a use label act for the user ([`Form`]).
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
        (Some(until), 3) if sign_in.key().is_some() => match sign_in.key_use() {
            Some(label) if valid_use(label) => format!(
                "Sign in to {audience} with sub3, and let its \"{label}\" key, which may be used outside this browser, act for you there until {until}."
            ),
            _ => return None,
        },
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

/// A use label as sub3 takes it: 1 to 32 of `a–z 0–9 -`, not starting or
/// ending with `-`.
fn valid_use(label: &str) -> bool {
    let b = label.as_bytes();
    let edge = |c: &u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    (1..=32).contains(&b.len())
        && b.iter().all(|c| edge(c) || *c == b'-')
        && b.first().is_some_and(edge)
        && b.last().is_some_and(edge)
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
const ERC6492_VALIDATOR: &str = include_str!("../../../assets/erc6492-validator.hex");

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
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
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

/// Whose key a grant lets in.
#[derive(Debug, Default, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// The key a page keeps in a browser; it connects with the page's
    /// `Origin` and a sub3 token. Entries written before program keys have
    /// no `kind`: they are these.
    #[default]
    Browser,
    /// A key the owner made for a program (§2.10); it connects without an
    /// `Origin`, as the app of `origin`.
    Program,
}

/// A browser key the owner let in, or a program key the owner made, as
/// `grants.json` keeps it.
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
    #[serde(default)]
    pub kind: Kind,
    /// A program key's name, as the page gave it (unchecked; for the list
    /// only; no control characters).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub name: String,
    /// Unix ms; 0 for a program key not used yet.
    pub first_used: u64,
    pub last_used: u64,
}

impl Grant {
    /// Match the permission a channel was admitted with. Labels and use
    /// times may change. Check expiry on both the old and current grant.
    pub fn still_matches(&self, admitted: &Grant, now: u64) -> bool {
        self.key == admitted.key
            && self.kind == admitted.kind
            && self.owner == admitted.owner
            && self.origin == admitted.origin
            && self.issued == admitted.issued
            && self.expires > now
            && admitted.expires > now
    }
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

impl Revoked {
    fn blocks_key(&self, key: &str, now: u64) -> bool {
        self.keys.get(key).is_some_and(|until| *until > now)
    }

    /// The grant may still be on disk if only the first of the two
    /// writes in a revocation has finished.
    pub fn refuses(&self, grant: &Grant, now: u64) -> bool {
        grant.issued < self.before || self.blocks_key(&grant.key, now)
    }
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
    /// One lock for account edits, including the grants and revocations
    /// they update. The individual save methods never acquire it again.
    fn lock_account(&self) -> anyhow::Result<std::fs::File> {
        self.lock_file(".account.lock")
    }

    pub fn owner(&self) -> anyhow::Result<Option<Owner>> {
        read(&self.dir().join("account.json"))
    }

    pub fn save_owner(&self, owner: Option<&Owner>) -> anyhow::Result<()> {
        let path = self.dir().join("account.json");
        match owner {
            Some(owner) => {
                self.replace_private_file("account.json", &serde_json::to_string_pretty(owner)?)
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
        self.replace_private_file("grants.json", &serde_json::to_string_pretty(grants)?)
    }

    pub fn revoked(&self) -> anyhow::Result<Revoked> {
        read(&self.dir().join("revoked.json"))
    }

    /// A new home may have no file yet. A damaged one cannot establish
    /// that a remembered permission is still valid.
    pub fn checked_revocations(&self) -> Result<Revoked, Refused> {
        self.revoked()
            .map_err(|_| "Could not verify revoked permissions".into())
    }

    pub fn save_revoked(&self, revoked: &Revoked) -> anyhow::Result<()> {
        self.replace_private_file("revoked.json", &serde_json::to_string_pretty(revoked)?)
    }

    /// A relay response can arrive after a logout or a newer sign-in.
    pub fn owner_reported(&self, mut reported: Owner) -> anyhow::Result<()> {
        let _lock = self.lock_account()?;
        if self.owner()?.as_ref() == Some(&reported) {
            reported.token = None;
            self.save_owner(Some(&reported))?;
        }
        Ok(())
    }

    /// Clear local access and collect the program keys to unregister
    /// before releasing the account lock for the relay calls.
    pub fn sign_out(&self) -> anyhow::Result<Option<(Owner, Vec<String>)>> {
        let _lock = self.lock_account()?;
        let Some(owner) = self.owner()? else {
            return Ok(None);
        };
        let programs = self
            .grants()
            .unwrap_or_default()
            .into_iter()
            .filter(|g| g.kind == Kind::Program)
            .map(|g| g.key)
            .collect();
        self.save_owner(None)?;
        self.save_grants(&[])?;
        Ok(Some((owner, programs)))
    }
}

/// Serialize read-modify-write across channels and CLI processes. A
/// concurrent sign-in or last-use update must not undo a revocation.
fn change_grants<T>(
    home: &Home,
    change: impl FnOnce(&mut Vec<Grant>) -> Result<T, Refused>,
) -> Result<T, Refused> {
    let _lock = home
        .lock_account()
        .map_err(|e| format!("Could not lock the permissions: {e:#}"))?;
    let mut grants = home
        .grants()
        .map_err(|e| format!("Could not read the permissions: {e:#}"))?;
    let out = change(&mut grants)?;
    home.save_grants(&grants)
        .map_err(|e| format!("Could not keep the permission: {e:#}"))?;
    Ok(out)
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
    let revoked = home.checked_revocations()?;
    if revoked.blocks_key(key, now) {
        return Err(
            "This browser's permission was revoked: sign in again from a new browser key".into(),
        );
    }
    let grants = home.grants().unwrap_or_default();
    if grants
        .iter()
        .any(|g| g.kind == Kind::Program && g.key == key)
    {
        // A program key is never a browser's, whatever a page signs.
        return Err("This key was made for a program: a browser cannot use it".into());
    }
    let is_known = |g: &Grant, before: u64| {
        g.kind == Kind::Browser
            && g.key == key
            && g.origin == origin
            && g.issued >= before
            && g.expires > now
            && g.owner == owner.owner
    };
    let known = grants.into_iter().find(|g| is_known(g, revoked.before));
    let (entry, new) = match (&known, grant) {
        // A newer signature replaces a remembered one (it may last longer).
        (_, Some(grant)) => {
            let checked = check(sub3, &owner.owner, origin, key, grant, &revoked).await?;
            let first_used = known.as_ref().map_or(now, |g| g.first_used);
            (
                Grant {
                    label: label.chars().take(80).collect(),
                    first_used,
                    last_used: now,
                    ..checked
                },
                known.is_none(),
            )
        }
        (Some(g), None) => (
            Grant {
                last_used: now,
                ..g.clone()
            },
            false,
        ),
        (None, None) => return Err("Sign in with sub3 to use this computer's agents".into()),
    };
    // Written back on the list as it is now (another channel may have
    // changed it while the signature was checked), and only if the key was
    // not revoked meanwhile.
    let signed = grant.is_some();
    change_grants(home, |grants| {
        if !home
            .owner()
            .ok()
            .flatten()
            .is_some_and(|o| o.owner == owner.owner)
        {
            return Err("This computer's owner changed meanwhile".into());
        }
        let revoked = home.checked_revocations()?;
        if revoked.blocks_key(key, now) {
            return Err(
                "This browser's permission was revoked: sign in again from a new browser key"
                    .into(),
            );
        }
        if entry.issued < revoked.before {
            return Err("Sign-ins from before a revocation no longer count: sign in again".into());
        }
        grants.retain(|g| g.kind == Kind::Program || (g.expires > now && g.owner == owner.owner));
        match (
            grants.iter().position(|g| is_known(g, revoked.before)),
            signed,
        ) {
            (Some(i), false) => grants[i].last_used = now,
            (None, false) => {
                return Err(
                    "This browser's permission was revoked or has ended: sign in again".into(),
                );
            }
            (Some(i), true) => {
                grants.remove(i);
                grants.push(entry.clone());
            }
            (None, true) => grants.push(entry.clone()),
        }
        Ok(())
    })?;
    Ok((entry, new))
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
    // A program key's permission names a key too; it is not a browser's.
    if sign_in.form() != Form::Browser || sign_in.key() != Some(key) {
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
        kind: Kind::Browser,
        name: String::new(),
        first_used: 0,
        last_used: 0,
    })
}

/// Refuse `key` from now on (and forget its grant). Returns the grants it
/// removed: a program key's must also be removed at the relay
/// ([`Registry::unregister`]).
pub fn revoke_key(home: &Home, key: &str) -> anyhow::Result<Vec<Grant>> {
    let now = now_ms();
    change_grants(home, |grants| {
        let (gone, kept) = std::mem::take(grants)
            .into_iter()
            .partition::<Vec<_>, _>(|g| g.key == key);
        *grants = kept;
        let mut revoked = home.revoked().map_err(|e| e.to_string())?;
        revoked.keys.retain(|_, until| *until > now);
        // Past the end of anything that key was let do (a program key may
        // last a year).
        let until = gone
            .iter()
            .map(|g| g.expires.saturating_add(SKEW_S * 1000))
            .chain(revoked.keys.get(key).copied())
            .chain([now + (KEY_LIFETIME_S + SKEW_S) * 1000])
            .max()
            .unwrap_or_default();
        revoked.keys.insert(key.to_string(), until);
        home.save_revoked(&revoked).map_err(|e| e.to_string())?;
        Ok(gone)
    })
    .map_err(anyhow::Error::msg)
}

/// Every grant signed before `before` (Unix ms) stops counting, program
/// keys too. Returns the grants it removed.
pub fn revoke_before(home: &Home, before: u64) -> anyhow::Result<Vec<Grant>> {
    let before = before.min(now_ms());
    change_grants(home, |grants| {
        let (gone, kept) = std::mem::take(grants)
            .into_iter()
            .partition::<Vec<_>, _>(|g| g.issued < before);
        *grants = kept;
        let mut revoked = home.revoked().map_err(|e| e.to_string())?;
        revoked.before = revoked.before.max(before);
        home.save_revoked(&revoked).map_err(|e| e.to_string())?;
        Ok(gone)
    })
    .map_err(anyhow::Error::msg)
}

// --- program keys (§2.10) ---

/// The relay's part in program keys: a program key is registered there as
/// a program pairing of this device (`POST /v1/pair` without an `Origin`,
/// then `/v1/pair/approve` signed by the device) and removed as one
/// (`/v1/revoke`). A trait so that what is decided around those calls can
/// be tested without a relay.
pub trait Registry {
    fn register(
        &self,
        key: &str,
        name: &str,
    ) -> impl std::future::Future<Output = anyhow::Result<()>> + Send;
    fn unregister(&self, key: &str)
    -> impl std::future::Future<Output = anyhow::Result<()>> + Send;
}

/// A program key's name as kept and shown: no control characters (terminal
/// escapes, new lines) and no bidirectional overrides (text that shows in
/// another order than it reads), trimmed. Not checked for length.
pub fn clean_label(text: &str) -> String {
    text.chars()
        .filter(|c| {
            !c.is_control()
                && !matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
        .collect::<String>()
        .trim()
        .to_string()
}

/// The live program key `key` of this computer's owner: not expired, not
/// revoked, not signed before "everything before". What a connection
/// without an `Origin` and without an account is, when it is not a pairing.
pub fn program_grant(home: &Home, key: &str) -> Option<Grant> {
    let owner = home.owner().ok().flatten()?;
    let now = now_ms();
    let revoked = home.revoked().ok()?;
    home.grants().ok()?.into_iter().find(|g| {
        g.kind == Kind::Program
            && g.key == key
            && g.owner == owner.owner
            && g.expires > now
            && !revoked.refuses(g, now)
    })
}

/// Whether the program key of a channel (the grant it came in with) may
/// still be used: the same grant, still live.
pub fn program_still_allowed(home: &Home, admitted: &Grant) -> Result<(), String> {
    match program_grant(home, &admitted.key) {
        Some(g) if g.still_matches(admitted, now_ms()) => Ok(()),
        _ if admitted.expires <= now_ms() => Err("this program key has expired".into()),
        _ => Err(
            "this program key was revoked, or this computer no longer belongs to its owner".into(),
        ),
    }
}

/// Note that a program key was used now (`firstUsed`, `lastUsed`). Best
/// effort. Its grant when this is its first use (`firstUsed` was not set):
/// the computer then says so once.
pub fn note_program_use(home: &Home, key: &str) -> Option<Grant> {
    let now = now_ms();
    change_grants(home, |grants| {
        let mut first = None;
        for g in grants
            .iter_mut()
            .filter(|g| g.kind == Kind::Program && g.key == key)
        {
            if g.first_used == 0 {
                g.first_used = now;
                first = Some(g.clone());
            }
            g.last_used = now;
        }
        Ok(first)
    })
    .ok()
    .flatten()
}

/// The notice for a program key's first use (its name cleaned, as everywhere
/// it is shown).
pub fn first_use_notice(grant: &Grant) -> String {
    format!(
        "A program started using the key {:?} of {}. Revoke: webacp revoke {}",
        clean_label(&grant.name),
        grant.origin,
        &grant.key[..8.min(grant.key.len())]
    )
}

/// `_webacp/account/keys/add`: check the owner's signature over a program
/// key's sign-in (`{message, signature}`) for a page of `origin` and for
/// this computer (`device`, its id), register
/// the key with the relay, keep it. Every check of §2.10; the channel has
/// already checked that it is a trusted page's (not a program's), end to
/// end encrypted. Nothing is kept unless the relay took the key, and the
/// relay's registration is undone (best effort) if anything fails after it.
pub async fn add_program_key(
    home: &Home,
    sub3: &Sub3,
    device: &str,
    origin: &str,
    name: &str,
    grant: &Value,
    relay: &impl Registry,
) -> Result<Grant, Refused> {
    let owner = home
        .owner()
        .ok()
        .flatten()
        .ok_or("This computer has no owner: run `webacp login` on it")?;
    let name = clean_label(name);
    let length = name.chars().count();
    if length == 0 || length > MAX_PROGRAM_NAME {
        return Err(format!(
            "Give the key a name of 1 to {MAX_PROGRAM_NAME} characters"
        ));
    }
    let message = grant["message"]
        .as_str()
        .ok_or("The sign-in has no message")?;
    let signature = grant["signature"]
        .as_str()
        .ok_or("The sign-in has no signature")?;
    let sign_in = parse(message).ok_or("The sign-in message is not one sub3 writes")?;
    let wanted = program_use(device);
    match (sign_in.form(), sign_in.key_use().unwrap_or_default()) {
        (Form::Use, label) if label == wanted => {}
        (Form::Use, "program") => {
            return Err(format!(
                "This sign-in is for a program key without a computer (\"program\"): a key for this computer is signed for \"{wanted}\""
            ));
        }
        (Form::Use, label) if label.starts_with(PROGRAM_USE_PREFIX) => {
            return Err(format!(
                "This sign-in is for a program key for another computer ({label:?}); this computer is \"{wanted}\""
            ));
        }
        (Form::Use, label) => {
            return Err(format!(
                "This sign-in is for a key used for {label:?}, not for a program key for this computer (\"{wanted}\")"
            ));
        }
        (Form::Browser, _) => {
            return Err("This sign-in lets a browser's key act for you, not a program's: this sub3 cannot make program keys".into());
        }
        (Form::Plain, _) => return Err("This sign-in does not name a key".into()),
    }
    if sign_in.domain != sub3.domain
        || sign_in.uri != sub3.login
        || sign_in.chain_id != sub3.chain_id
    {
        return Err(format!("The sign-in is not from {}", sub3.base));
    }
    if sign_in.owner() != owner.owner {
        return Err("The sign-in is not from this computer's owner".into());
    }
    if sign_in.audience() != origin {
        return Err("The sign-in is for another website".into());
    }
    let key = sign_in.key().unwrap_or_default().to_string();
    // A key a program can sign with: a point on the curve, not a weak one
    // (`parse` checks only that it is 32 bytes).
    let point = webacp_proto::auth::unb64(&key)
        .and_then(|b| <[u8; 32]>::try_from(b).ok())
        .and_then(|b| ed25519_dalek::VerifyingKey::from_bytes(&b).ok());
    if !point.is_some_and(|k| !k.is_weak()) {
        return Err("The key is not a usable Ed25519 public key".into());
    }
    let now = now_ms();
    let revoked = home.checked_revocations()?;
    if revoked.blocks_key(&key, now) {
        return Err("This key was revoked: make a new one".into());
    }
    let pairings = home
        .pairings()
        .map_err(|e| format!("Could not read the pairings: {e:#}"))?;
    let grants = home
        .grants()
        .map_err(|e| format!("Could not read the permissions: {e:#}"))?;
    if pairings.iter().any(|p| p.key == key) || grants.iter().any(|g| g.key == key) {
        return Err("This key is already known to this computer: make a new one".into());
    }
    let issued = time(&sign_in.issued_at).unwrap_or(u64::MAX);
    let expires = sign_in.expiration.as_deref().and_then(time).unwrap_or(0);
    let now_s = now / 1000;
    if issued > now_s + SKEW_S || issued + LOGIN_AGE_S < now_s {
        return Err(
            "The signature is not fresh: a new program key needs a signature made just now".into(),
        );
    }
    if issued * 1000 < revoked.before {
        return Err("Sign-ins from before a revocation no longer count: sign again".into());
    }
    if expires <= now_s {
        return Err("The sign-in has expired already".into());
    }
    if expires - issued.min(expires) > PROGRAM_KEY_LIFETIME_S {
        return Err("A program key lasts at most 366 days".into());
    }
    let live = |grants: &[Grant]| {
        grants
            .iter()
            .filter(|g| {
                g.kind == Kind::Program
                    && g.origin == origin
                    && g.owner == owner.owner
                    && g.expires > now
            })
            .count()
    };
    if live(&grants) >= MAX_PROGRAM_KEYS {
        return Err(format!(
            "{origin} already has {MAX_PROGRAM_KEYS} program keys on this computer: revoke one first"
        ));
    }
    match signature_ok(sub3, &owner.owner, message, signature).await {
        Ok(true) => {}
        Ok(false) => return Err("The signature is not the owner's".into()),
        Err(e) => return Err(format!("Could not check the signature: {e:#}")),
    }

    // The relay first: a key kept here that the relay does not know could
    // never connect.
    if let Err(e) = relay.register(&key, &name).await {
        // It may have been registered before the answer was lost.
        let _ = relay.unregister(&key).await;
        return Err(format!(
            "The relay did not take the key ({e:#}); nothing was kept"
        ));
    }
    let entry = Grant {
        key: key.clone(),
        origin: origin.to_string(),
        owner: owner.owner.clone(),
        issued: issued * 1000,
        expires: expires * 1000,
        label: String::new(),
        kind: Kind::Program,
        name,
        first_used: 0,
        last_used: 0,
    };
    // Checked again on the list as it is now: another page may have added
    // keys, or the owner signed out, while the relay was asked.
    let kept = change_grants(home, |grants| {
        if home.owner().ok().flatten().map(|o| o.owner) != Some(owner.owner.clone()) {
            return Err("This computer's owner changed meanwhile".into());
        }
        let revoked = home.checked_revocations()?;
        if revoked.refuses(&entry, now_ms()) {
            return Err("This permission was revoked meanwhile: sign again".into());
        }
        if grants.iter().any(|g| g.key == key) {
            return Err("This key is already known to this computer: make a new one".into());
        }
        if live(grants) >= MAX_PROGRAM_KEYS {
            return Err(format!(
                "{origin} already has {MAX_PROGRAM_KEYS} program keys on this computer: revoke one first"
            ));
        }
        grants.push(entry.clone());
        Ok(())
    });
    if let Err(e) = kept {
        let _ = relay.unregister(&key).await;
        return Err(format!("{e}; nothing was kept"));
    }
    Ok(entry)
}

/// Program keys that ended (expired, or of another owner): to remove here
/// and at the relay.
pub fn ended_program_keys(home: &Home) -> Vec<Grant> {
    let owner = home.owner().ok().flatten().map(|o| o.owner);
    let now = now_ms();
    home.grants()
        .unwrap_or_default()
        .into_iter()
        .filter(|g| {
            g.kind == Kind::Program && (g.expires <= now || Some(&g.owner) != owner.as_ref())
        })
        .collect()
}

/// Forget the grant of `key` (no revocation: it ended by itself).
pub fn forget(home: &Home, key: &str, issued: u64) -> anyhow::Result<()> {
    change_grants(home, |grants| {
        grants.retain(|g| !(g.key == key && g.issued == issued));
        Ok(())
    })
    .map_err(anyhow::Error::msg)
}

// --- signing in on this computer ---

/// The page sub3 sends the browser back to. It hands the result to the
/// address beside it (`result`, under the same secret path), as JSON, with
/// the nonce it was served: another website can neither send JSON here
/// without a preflight this address never answers, nor read the nonce.
const CALLBACK_PAGE: &str = r##"<!doctype html><meta charset="utf-8"><title>webacp</title>
<body style="font:16px system-ui;max-width:32em;margin:15vh auto;padding:0 1em">
<p id="m">…</p>
<script>
const nonce = "{NONCE}";
const h = location.hash; history.replaceState(null, "", location.pathname);
const say = (t) => (document.getElementById("m").textContent = t);
if (h.startsWith("#sub3=")) {
  fetch("result", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ result: h.slice(6), nonce }) })
    .then((r) => r.text()).then(say, () => say("webacp stopped waiting. Run `webacp login` again."));
} else say("Sign-in cancelled. You can close this tab.");
</script>"##;

/// 32 random bytes, base64url.
fn random_token() -> anyhow::Result<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| anyhow::anyhow!("no randomness: {e}"))?;
    Ok(webacp_proto::auth::b64(&bytes))
}

/// `a == b` in a time that does not tell how much of a secret was right.
fn same_secret(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// Whether a request to the loopback address is the callback page's own
/// (`origin` is the loopback address's): any other page in the browser can
/// reach this address too, while the sign-in waits. `Err` is the refusal.
fn from_callback_page(
    headers: &axum::http::HeaderMap,
    origin: &str,
) -> Result<(), (axum::http::StatusCode, &'static str)> {
    use axum::http::StatusCode;
    let header = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
    // Browsers name the requesting page; a request without `Origin` is not
    // the callback page's fetch.
    if header("sec-fetch-site").is_some_and(|s| s != "same-origin")
        || header("origin") != Some(origin)
    {
        return Err((StatusCode::FORBIDDEN, "Only the sign-in page can send this"));
    }
    let json = header("content-type")
        .and_then(|t| t.split(';').next())
        .is_some_and(|t| t.trim().eq_ignore_ascii_case("application/json"));
    if !json {
        return Err((StatusCode::UNSUPPORTED_MEDIA_TYPE, "Expected JSON"));
    }
    Ok(())
}

/// Sign in on this computer: open sub3's page in the browser, wait for the
/// result on a loopback address, check the signature here, keep the owner.
/// Returns the owner and the sub3 token (for telling the relay).
pub async fn login(home: &Home, sub3: &Sub3) -> anyhow::Result<(Owner, String)> {
    login_with(home, sub3, |url| {
        eprintln!("  Sign in with your wallet in the browser:\n  {url}\n");
        open_in_browser(url);
    })
    .await
}

/// [`login`], with `show` given the sign-in page's address (tests take it
/// instead of a browser).
async fn login_with(
    home: &Home,
    sub3: &Sub3,
    show: impl FnOnce(&str),
) -> anyhow::Result<(Owner, String)> {
    use axum::Router;
    use axum::routing::{get, post};

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .context("opening a local address for the sign-in")?;
    let origin = format!("http://127.0.0.1:{}", listener.local_addr()?.port());
    // Any page in the browser can reach this address while the sign-in
    // waits. Only the return address given to sub3 knows `secret`; only the
    // callback page it serves knows `nonce`; the first result that passes
    // is the only one taken.
    let secret = random_token()?;
    let nonce = random_token()?;
    let page = CALLBACK_PAGE.replace("{NONCE}", &nonce);
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    let expected = origin.clone();
    let app = Router::new()
        .route(
            &format!("/{secret}/callback"),
            get(move || async move { axum::response::Html(page) }),
        )
        .route(
            &format!("/{secret}/result"),
            post(move |headers: axum::http::HeaderMap, body: String| {
                use axum::http::StatusCode;
                let tx = tx.clone();
                let expected = expected.clone();
                let nonce = nonce.clone();
                async move {
                    from_callback_page(&headers, &expected)?;
                    let sent: Value = serde_json::from_str(&body)
                        .map_err(|_| (StatusCode::BAD_REQUEST, "Expected JSON"))?;
                    let (Some(result), Some(given)) =
                        (sent["result"].as_str(), sent["nonce"].as_str())
                    else {
                        return Err((StatusCode::BAD_REQUEST, "Expected {result, nonce}"));
                    };
                    if !same_secret(given.as_bytes(), nonce.as_bytes()) {
                        return Err((StatusCode::FORBIDDEN, "Only the sign-in page can send this"));
                    }
                    let Some(tx) = tx.lock().unwrap_or_else(|e| e.into_inner()).take() else {
                        return Err((StatusCode::GONE, "webacp already has a sign-in result"));
                    };
                    let _ = tx.send(result.to_string());
                    Ok("Signed in. You can close this tab and go back to the terminal.")
                }
            }),
        );
    let server = tokio::spawn(async move { axum::serve(listener, app).await });
    let url = format!(
        "{}/login?lang=auto&return={}",
        sub3.base,
        urlencode(&format!("{origin}/{secret}/callback"))
    );
    show(&url);
    let body = tokio::time::timeout(Duration::from_secs(15 * 60), rx)
        .await
        .context("no sign-in within 15 minutes")?
        .context("the sign-in page went away")?;
    // One result: nothing more is listened to.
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
    let _lock = home.lock_account()?;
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
    identity: &crate::device::home::Identity,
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
        .post(format!(
            "{}/v1/owner",
            crate::device::home::http_base(relay)
        ))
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
pub async fn relay_status(
    relay: &str,
    identity: &crate::device::home::Identity,
) -> anyhow::Result<Value> {
    let ts = now_ms();
    let sig = identity.sign(&webacp_proto::auth::account_text(&identity.device, ts));
    let url = format!(
        "{}/v1/account?device={}&pub={}&ts={ts}&sig={sig}",
        crate::device::home::http_base(relay),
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
mod tests;
