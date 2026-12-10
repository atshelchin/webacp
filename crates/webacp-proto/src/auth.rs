//! Keys, signatures and pairing codes (`docs/DESIGN.md` §3.1–3.4, §4).
//!
//! Every key is Ed25519. A device's id is derived from its public key, so
//! nobody can claim another device's id. Every signed request carries a
//! Unix-milliseconds timestamp inside the signed text and is refused when it
//! is more than [`MAX_SKEW_MS`] away from the relay's clock.
//!
//! Signed texts are lines joined with `\n`, the first naming the purpose and
//! version, so a signature for one purpose never passes for another:
//!
//! | purpose | signed by | text |
//! |---|---|---|
//! | device connects | device | `webacp/device/v1`, device, ts |
//! | browser connects | browser | `webacp/connect/v1`, device, ts |
//! | device approves a pairing | device | `webacp/approve/v1`, code, device, ts |
//! | device revokes an app | device | `webacp/revoke/v1`, device, browser key, ts |
//! | device invites a page (QR code) | device | `webacp/invite/v1`, device, ts |
//! | page offers end-to-end keys | browser | `webacp/e2e-offer/v1`, device, page's ephemeral key |
//! | device accepts them | device | `webacp/e2e-accept/v1`, device, page's key, device's ephemeral key |

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use ed25519_dalek::{Signature, Verifier as _, VerifyingKey};
use sha2::{Digest as _, Sha256};

/// How far a signed timestamp may be from the verifier's clock.
pub const MAX_SKEW_MS: u64 = 5 * 60 * 1000;

pub fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub fn unb64(text: &str) -> Option<Vec<u8>> {
    URL_SAFE_NO_PAD.decode(text).ok()
}

/// A device's id: the first 15 bytes of SHA-256 of its public key, in
/// lowercase base32 (24 characters).
pub fn device_id(public_key: &[u8; 32]) -> String {
    let digest = Sha256::digest(public_key);
    base32_lower(&digest[..15])
}

fn base32_lower(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 32] = b"abcdefghijklmnopqrstuvwxyz234567";
    let mut out = String::new();
    let (mut buffer, mut bits) = (0u32, 0u32);
    for byte in bytes {
        buffer = (buffer << 8) | u32::from(*byte);
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((buffer >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((buffer << (5 - bits)) & 31) as usize] as char);
    }
    out
}

fn text(purpose: &str, fields: &[&str]) -> String {
    let mut text = format!("webacp/{purpose}/v1");
    for field in fields {
        text.push('\n');
        text.push_str(field);
    }
    text
}

pub fn device_connect_text(device: &str, ts: u64) -> String {
    text("device", &[device, &ts.to_string()])
}

pub fn browser_connect_text(device: &str, ts: u64) -> String {
    text("connect", &[device, &ts.to_string()])
}

pub fn approve_text(code: &str, device: &str, ts: u64) -> String {
    text("approve", &[code, device, &ts.to_string()])
}

pub fn invite_text(device: &str, ts: u64) -> String {
    text("invite", &[device, &ts.to_string()])
}

pub fn revoke_text(device: &str, browser_key: &str, ts: u64) -> String {
    text("revoke", &[device, browser_key, &ts.to_string()])
}

/// A device saying whose it is (`owner`, a lowercase address; empty to
/// sign out), `docs/DESIGN.md` §14.
pub fn owner_text(device: &str, owner: &str, ts: u64) -> String {
    text("owner", &[device, owner, &ts.to_string()])
}

/// A device asking for its owner's account.
pub fn account_text(device: &str, ts: u64) -> String {
    text("account", &[device, &ts.to_string()])
}

pub fn e2e_offer_text(device: &str, page_ephemeral: &str) -> String {
    text("e2e-offer", &[device, page_ephemeral])
}

pub fn e2e_accept_text(device: &str, page_ephemeral: &str, device_ephemeral: &str) -> String {
    text("e2e-accept", &[device, page_ephemeral, device_ephemeral])
}

/// The six-digit code both sides show after pairing, `123 456`: the first
/// 32 bits of SHA-256 over the browser key and the device key, mod 10⁶.
/// If they match, nobody (not even the relay) swapped a key in between.
pub fn pairing_check_code(browser_key: &str, device_public_key: &str) -> String {
    let digest = Sha256::digest(text("pair-check", &[browser_key, device_public_key]).as_bytes());
    let n = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 1_000_000;
    format!("{:03} {:03}", n / 1000, n % 1000)
}

/// Whether `ts` (Unix ms) is within [`MAX_SKEW_MS`] of `now`.
pub fn fresh(ts: u64, now: u64) -> bool {
    ts.abs_diff(now) <= MAX_SKEW_MS
}

/// Whether `signature` (base64url) is `public_key`'s (base64url, 32 bytes)
/// signature of `message`.
pub fn verify(public_key: &str, message: &str, signature: &str) -> bool {
    let (Some(key), Some(sig)) = (unb64(public_key), unb64(signature)) else {
        return false;
    };
    let (Ok(key), Ok(sig)) = (<[u8; 32]>::try_from(key), <[u8; 64]>::try_from(sig)) else {
        return false;
    };
    let Ok(key) = VerifyingKey::from_bytes(&key) else {
        return false;
    };
    key.verify(message.as_bytes(), &Signature::from_bytes(&sig))
        .is_ok()
}

/// Whether `public_key` is the key of `device` and signed `message`.
pub fn verify_device(device: &str, public_key: &str, message: &str, signature: &str) -> bool {
    let Some(Ok(key)) = unb64(public_key).map(<[u8; 32]>::try_from) else {
        return false;
    };
    device_id(&key) == device && verify(public_key, message, signature)
}

/// Whether a browser key is well-formed: 32 bytes, base64url.
pub fn valid_key(public_key: &str) -> bool {
    public_key.len() == 43 && unb64(public_key).is_some_and(|k| k.len() == 32)
}

/// Pairing codes: 8 characters of Crockford base32 (no I, L, O, U), about
/// 40 bits, shown as `XXXX-XXXX`.
pub mod code {
    pub const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

    /// A code from 5 random bytes, in canonical form (8 characters, no dash).
    pub fn from_random(bytes: [u8; 5]) -> String {
        let mut value = bytes.iter().fold(0u64, |acc, b| (acc << 8) | u64::from(*b));
        let mut out = [0u8; 8];
        for slot in out.iter_mut().rev() {
            *slot = ALPHABET[(value & 31) as usize];
            value >>= 5;
        }
        String::from_utf8(out.to_vec()).expect("ASCII")
    }

    /// The canonical form of what a person typed: case and dashes ignored,
    /// and the look-alikes Crockford allows (O → 0, I/L → 1).
    pub fn normalize(typed: &str) -> Option<String> {
        let mut out = String::with_capacity(8);
        for c in typed.chars().filter(|c| !matches!(c, '-' | ' ')) {
            let c = match c.to_ascii_uppercase() {
                'O' => '0',
                'I' | 'L' => '1',
                c => c,
            };
            if !ALPHABET.contains(&(c as u8)) || !c.is_ascii() {
                return None;
            }
            out.push(c);
        }
        (out.len() == 8).then_some(out)
    }

    /// `XXXX-XXXX` for display.
    pub fn display(code: &str) -> String {
        if code.len() == 8 {
            format!("{}-{}", &code[..4], &code[4..])
        } else {
            code.to_string()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer as _, SigningKey};

    fn key() -> SigningKey {
        SigningKey::from_bytes(&[7u8; 32])
    }

    #[test]
    fn device_ids_are_derived_from_the_key() {
        let public = key().verifying_key().to_bytes();
        let id = device_id(&public);
        assert_eq!(id.len(), 24);
        assert!(crate::valid_device_id(&id));
        assert_ne!(id, device_id(&[8u8; 32]));
        assert_eq!(base32_lower(b"foobar"), "mzxw6ytboi");
    }

    #[test]
    fn signatures_bind_purpose_device_and_time() {
        let signing = key();
        let public = b64(&signing.verifying_key().to_bytes());
        let device = device_id(&signing.verifying_key().to_bytes());
        let message = device_connect_text(&device, 1_000);
        let sig = b64(&signing.sign(message.as_bytes()).to_bytes());

        assert!(verify_device(&device, &public, &message, &sig));
        assert!(
            !verify_device("aaaaaaaaaaaaaaaaaaaaaaaa", &public, &message, &sig),
            "another id"
        );
        assert!(
            !verify(&public, &device_connect_text(&device, 1_001), &sig),
            "another time"
        );
        assert!(
            !verify(&public, &browser_connect_text(&device, 1_000), &sig),
            "another purpose"
        );
        assert!(!verify(&public, &message, "not-base64!"));
        assert!(!verify("short", &message, &sig));
    }

    #[test]
    fn check_codes() {
        let a = pairing_check_code("key-a", "dev-1");
        assert_eq!(a.len(), 7);
        assert_eq!(a, pairing_check_code("key-a", "dev-1"));
        assert_ne!(a, pairing_check_code("key-b", "dev-1"));
        // Fixed vectors, shared with the page's JavaScript (docs/PROTOCOL.md).
        assert_eq!(
            pairing_check_code(&"A".repeat(43), &"B".repeat(43)),
            "580 944"
        );
        let zero_key = unb64(&"A".repeat(43)).unwrap();
        assert_eq!(
            device_id(&zero_key.try_into().unwrap()),
            "mzuhvlpymk6xo3epygfy5h4o"
        );
    }

    #[test]
    fn freshness() {
        assert!(fresh(1_000_000, 1_000_000 + MAX_SKEW_MS));
        assert!(!fresh(1_000_000, 1_000_001 + MAX_SKEW_MS));
        assert!(fresh(1_000_000 + MAX_SKEW_MS, 1_000_000));
    }

    #[test]
    fn keys() {
        assert!(valid_key(&b64(&[1u8; 32])));
        assert!(!valid_key(&b64(&[1u8; 31])));
        assert!(!valid_key("x"));
    }

    #[test]
    fn codes() {
        let c = code::from_random([0xff, 0, 0x12, 0x34, 0x56]);
        assert_eq!(c.len(), 8);
        assert_eq!(
            code::normalize(&code::display(&c)).as_deref(),
            Some(c.as_str())
        );
        assert_eq!(code::from_random([0; 5]), "00000000");
        assert_eq!(code::normalize("k7qm-2xpd").as_deref(), Some("K7QM2XPD"));
        assert_eq!(code::normalize("o1il 0000").as_deref(), Some("01110000"));
        assert_eq!(code::normalize("K7QM-2XP"), None);
        assert_eq!(
            code::normalize("K7QM-2XPU"),
            None,
            "U is not in the alphabet"
        );
        assert_eq!(code::normalize("K7QM-2XPÉ"), None);
    }
}
