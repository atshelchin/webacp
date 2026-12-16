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
//! | device answers a pairing with its nonce | device | `webacp/pair-nonce/v2`, code, device, nonce, ts |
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

/// The pairing check (`docs/PROTOCOL.md` §2.2): six digits both sides show
/// before the person approves, made so that a relay in the middle gets one
/// guess at them, not as many as it can compute.
///
/// Commit, then reveal (the numeric comparison of Bluetooth LE Secure
/// Connections, ZRTP's short authentication string):
///
/// 1. The page draws a secret nonce `Np` and sends only its
///    [`check::commitment`] with `POST /v1/pair`.
/// 2. The device reads the page's key and commitment, draws its own nonce
///    `Nd` and sends it in the clear with its public key.
/// 3. Only then does the page reveal `Np`; the device checks it against
///    the commitment ([`check::opens`]).
/// 4. Both show [`check::code`] over the origin, both keys and both nonces.
///
/// A relay that swaps keys must commit to a nonce of its own towards the
/// device before it sees `Nd`, and give the page a nonce of its own before
/// the page reveals `Np`: whatever it chooses, the two codes are equal with
/// probability 10⁻⁶ per pairing, and the person sees them differ.
/// (Version 1, SHA-256 over the two keys alone, let a relay search keys
/// until the codes matched.)
pub mod check {
    use super::{Sha256, unb64};
    use sha2::Digest as _;

    /// Bytes of each nonce (base64url, 43 characters).
    pub const NONCE_BYTES: usize = 32;

    fn text(purpose: &str, fields: &[&str]) -> String {
        let mut text = format!("webacp/{purpose}/v2");
        for field in fields {
            text.push('\n');
            text.push_str(field);
        }
        text
    }

    /// Whether `nonce` is 32 bytes, base64url without padding.
    pub fn valid_nonce(nonce: &str) -> bool {
        nonce.len() == 43 && unb64(nonce).is_some_and(|n| n.len() == NONCE_BYTES)
    }

    /// The page's commitment to its nonce: base64url of
    /// SHA-256(`webacp/pair-commit/v2\n<page key>\n<page nonce>`).
    pub fn commitment(page_key: &str, page_nonce: &str) -> String {
        super::b64(&Sha256::digest(
            text("pair-commit", &[page_key, page_nonce]).as_bytes(),
        ))
    }

    /// Whether `page_nonce` is the one `commitment` was made for.
    pub fn opens(commitment: &str, page_key: &str, page_nonce: &str) -> bool {
        valid_nonce(page_nonce) && self::commitment(page_key, page_nonce) == commitment
    }

    /// The six digits, `123 456`: the first 4 bytes of
    /// SHA-256(`webacp/pair-check/v2\n<origin>\n<page key>\n<device public
    /// key>\n<page nonce>\n<device nonce>`) as a big-endian number, mod
    /// 10⁶, in two groups of three. `origin`: the page's, as the relay
    /// recorded it; none (an empty line) for a program.
    pub fn code(
        origin: Option<&str>,
        page_key: &str,
        device_public_key: &str,
        page_nonce: &str,
        device_nonce: &str,
    ) -> String {
        let digest = Sha256::digest(
            text(
                "pair-check",
                &[
                    origin.unwrap_or_default(),
                    page_key,
                    device_public_key,
                    page_nonce,
                    device_nonce,
                ],
            )
            .as_bytes(),
        );
        let n = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 1_000_000;
        format!("{:03} {:03}", n / 1000, n % 1000)
    }

    /// What the device signs when it answers a pairing with its nonce.
    pub fn nonce_text(code: &str, device: &str, nonce: &str, ts: u64) -> String {
        text("pair-nonce", &[code, device, nonce, &ts.to_string()])
    }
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
        if code.len() == 8 && code.is_ascii() {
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
        let (np, nd) = (b64(&[1u8; 32]), b64(&[2u8; 32]));
        let (key, dev) = ("A".repeat(43), "B".repeat(43));
        let origin = Some("https://app.example");
        let a = check::code(origin, &key, &dev, &np, &nd);
        assert_eq!(a.len(), 7);
        assert_eq!(a, check::code(origin, &key, &dev, &np, &nd));
        // Every input counts: origin, both keys, both nonces.
        for other in [
            check::code(None, &key, &dev, &np, &nd),
            check::code(Some("https://evil.example"), &key, &dev, &np, &nd),
            check::code(origin, &dev, &key, &np, &nd),
            check::code(origin, &key, &key, &np, &nd),
            check::code(origin, &key, &dev, &nd, &np),
            check::code(origin, &key, &dev, &np, &np),
        ] {
            assert_ne!(a, other);
        }
        // Fixed vectors, shared with the page's JavaScript (docs/PROTOCOL.md §2.2).
        assert_eq!(np, "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE");
        assert_eq!(nd, "AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI");
        assert_eq!(
            check::commitment(&key, &np),
            "ZHkJNo1_r4wGY8pUxqVkyWFQVQvapFpJ4yHxTP1_7p8"
        );
        assert_eq!(a, "550 485");
        assert_eq!(check::code(None, &key, &dev, &np, &nd), "562 546");
        let zero_key = unb64(&"A".repeat(43)).unwrap();
        assert_eq!(
            device_id(&zero_key.try_into().unwrap()),
            "mzuhvlpymk6xo3epygfy5h4o"
        );
    }

    #[test]
    fn a_commitment_opens_only_with_its_nonce() {
        let key = "A".repeat(43);
        let np = b64(&[1u8; 32]);
        let commit = check::commitment(&key, &np);
        assert_eq!(commit.len(), 43);
        assert!(check::opens(&commit, &key, &np));
        assert!(
            !check::opens(&commit, &key, &b64(&[3u8; 32])),
            "another nonce"
        );
        assert!(!check::opens(&commit, &"B".repeat(43), &np), "another key");
        assert!(!check::opens(&commit, &key, "short"), "not a nonce");
        assert!(check::valid_nonce(&np));
        assert!(!check::valid_nonce(&b64(&[1u8; 31])));
        assert!(!check::valid_nonce("not base64url!"));
    }

    /// The attack the commitment closes: a relay that swaps both keys
    /// (its own towards each side) and tries again as often as it likes.
    /// With the old code it searched its keys until the two sides' codes
    /// matched (1.6 to 114 s measured). Now its nonce towards the device is
    /// fixed by a commitment before it sees the device's, and its key and
    /// nonce towards the page are given before the page reveals its own: it
    /// knows the device's code, but each attempt is one guess at the page's,
    /// a fresh random six-digit number.
    #[test]
    fn a_relay_in_the_middle_gets_one_guess_per_pairing() {
        // A deterministic stand-in for random bytes (SHA-256 of a counter).
        let mut counter = 0u64;
        let mut random = move || -> String {
            counter += 1;
            b64(&Sha256::digest(counter.to_be_bytes()))
        };
        let origin = Some("https://app.example");
        let (page_key, device_pub) = (random(), random());
        let attempts = 100_000;
        let mut matched = 0u32;
        for _ in 0..attempts {
            // The page commits; the relay sees only the commitment.
            let np = random();
            // Towards the device the relay plays a page with its own key,
            // and must commit before the device answers.
            let (fake_key, fake_np) = (random(), random());
            let fake_commit = check::commitment(&fake_key, &fake_np);
            // The device answers the commitment it saw with a fresh nonce.
            let nd = random();
            // The device's code is now fixed, and the relay can compute it...
            assert!(check::opens(&fake_commit, &fake_key, &fake_np));
            let device_code = check::code(origin, &fake_key, &device_pub, &fake_np, &nd);
            // ...but towards the page it plays a device whose key and nonce
            // the page holds before it reveals `np`.
            let (fake_pub, fake_nd) = (random(), random());
            let page_code = check::code(origin, &page_key, &fake_pub, &np, &fake_nd);
            if page_code == device_code {
                matched += 1;
            }
        }
        // 0.1 matches are expected in 100 000 attempts (10⁻⁶ each).
        assert!(matched <= 2, "{matched} of {attempts} attempts matched");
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
