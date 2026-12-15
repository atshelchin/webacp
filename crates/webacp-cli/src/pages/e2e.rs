//! End-to-end encryption between the page and the device
//! (`docs/PROTOCOL.md` §2.5): the relay forwards only ciphertext.
//!
//! 1. Page → device, plaintext: `_webacp/e2e/offer {pub, sig}`: a fresh
//!    X25519 key, signed with the page's paired Ed25519 key.
//! 2. Device → page, plaintext: `_webacp/e2e/accept {pub, sig}`: the
//!    device's fresh X25519 key, signed with the device key.
//! 3. Both: shared = X25519; per direction, key = HKDF-SHA256(shared,
//!    salt = page key ‖ device key, info = `webacp/e2e/v1 page>device` or
//!    `… device>page`). AES-256-GCM, nonce = 4 zero bytes ‖ the 64-bit
//!    big-endian frame number, AAD = `webacp/e2e/v1`.
//! 4. Every message after that, both ways: `_webacp/e2e {n, c}`, `n`
//!    counting from 0 in each direction and checked, `c` the ciphertext
//!    (with tag), base64url.

use aes_gcm::aead::{Aead as _, KeyInit as _, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hkdf::Hkdf;
use serde_json::{Value, json};
use sha2::Sha256;
use webacp_proto::auth;
use x25519_dalek::{PublicKey, StaticSecret};

use crate::device::home::Identity;

const AAD: &[u8] = b"webacp/e2e/v1";
/// Same conservative budget as clients/ts/rpc.ts. 128 bytes cover both JSON
/// framing and the relay prefix, 16 bytes are the GCM authentication tag.
pub const MAX_PLAINTEXT: usize = (webacp_proto::MAX_MESSAGE - 128) / 4 * 3 - 16;
pub const METHOD: &str = "_webacp/e2e";
pub const OFFER: &str = "_webacp/e2e/offer";
pub const ACCEPT: &str = "_webacp/e2e/accept";

pub struct Session {
    send: Aes256Gcm,
    recv: Aes256Gcm,
    send_n: u64,
    recv_n: u64,
}

fn nonce(n: u64) -> [u8; 12] {
    let mut nonce = [0u8; 12];
    nonce[4..].copy_from_slice(&n.to_be_bytes());
    nonce
}

fn key32(text: &str) -> Option<[u8; 32]> {
    auth::unb64(text).and_then(|b| <[u8; 32]>::try_from(b).ok())
}

/// The two directions' keys from the shared secret (page side first).
fn derive(shared: &[u8; 32], page: &[u8; 32], device: &[u8; 32]) -> (Aes256Gcm, Aes256Gcm) {
    let mut salt = [0u8; 64];
    salt[..32].copy_from_slice(page);
    salt[32..].copy_from_slice(device);
    let hkdf = Hkdf::<Sha256>::new(Some(&salt), shared);
    let mut page_to_device = [0u8; 32];
    let mut device_to_page = [0u8; 32];
    hkdf.expand(b"webacp/e2e/v1 page>device", &mut page_to_device)
        .expect("32 bytes");
    hkdf.expand(b"webacp/e2e/v1 device>page", &mut device_to_page)
        .expect("32 bytes");
    (
        Aes256Gcm::new_from_slice(&page_to_device).expect("32 bytes"),
        Aes256Gcm::new_from_slice(&device_to_page).expect("32 bytes"),
    )
}

/// Check the page's offer (signed with `browser_key`, the key it paired
/// with) and answer it: the session, and the params of `_webacp/e2e/accept`.
pub fn accept(
    identity: &Identity,
    browser_key: &str,
    offer: &Value,
) -> Result<(Session, Value), String> {
    let page_pub = offer["pub"].as_str().ok_or("the offer has no `pub`")?;
    let sig = offer["sig"].as_str().ok_or("the offer has no `sig`")?;
    if !auth::verify(
        browser_key,
        &auth::e2e_offer_text(&identity.device, page_pub),
        sig,
    ) {
        return Err("the offer is not signed by the paired page".into());
    }
    let page = key32(page_pub).ok_or("`pub` must be a 32-byte X25519 key, base64url")?;
    let mut seed = [0u8; 32];
    getrandom::fill(&mut seed).map_err(|e| format!("no randomness: {e}"))?;
    let secret = StaticSecret::from(seed);
    let device = PublicKey::from(&secret).to_bytes();
    let shared = secret.diffie_hellman(&PublicKey::from(page));
    if !shared.was_contributory() {
        return Err("a degenerate key".into());
    }
    let (page_to_device, device_to_page) = derive(shared.as_bytes(), &page, &device);
    let device_pub = auth::b64(&device);
    let accept_sig = identity.sign(&auth::e2e_accept_text(
        &identity.device,
        page_pub,
        &device_pub,
    ));
    Ok((
        Session {
            send: device_to_page,
            recv: page_to_device,
            send_n: 0,
            recv_n: 0,
        },
        json!({ "pub": device_pub, "sig": accept_sig }),
    ))
}

impl Session {
    /// `message` as an `_webacp/e2e` notification.
    pub fn seal(&mut self, message: &str) -> String {
        let n = self.send_n;
        self.send_n += 1;
        let cipher = self
            .send
            .encrypt(
                Nonce::from_slice(&nonce(n)),
                Payload {
                    msg: message.as_bytes(),
                    aad: AAD,
                },
            )
            .expect("AES-GCM encrypts any length we send");
        json!({ "jsonrpc": "2.0", "method": METHOD, "params": { "n": n, "c": auth::b64(&cipher) } })
            .to_string()
    }

    /// The message inside an `_webacp/e2e` notification's params.
    pub fn open(&mut self, params: &Value) -> Result<String, String> {
        let n = params["n"].as_u64().ok_or("no frame number")?;
        if n != self.recv_n {
            return Err(format!("frame {n} out of order (expected {})", self.recv_n));
        }
        let cipher = params["c"]
            .as_str()
            .and_then(auth::unb64)
            .ok_or("no ciphertext")?;
        let plain = self
            .recv
            .decrypt(
                Nonce::from_slice(&nonce(n)),
                Payload {
                    msg: &cipher,
                    aad: AAD,
                },
            )
            .map_err(|_| "a frame that does not decrypt")?;
        self.recv_n += 1;
        String::from_utf8(plain).map_err(|_| "a frame that is not UTF-8".into())
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use ed25519_dalek::{Signer as _, SigningKey};

    /// The page's side of the handshake, as a page implements it.
    pub struct Page {
        secret: StaticSecret,
        pub public: String,
    }

    impl Page {
        pub fn new() -> Page {
            let secret = StaticSecret::from([9u8; 32]);
            let public = auth::b64(&PublicKey::from(&secret).to_bytes());
            Page { secret, public }
        }

        /// From the device's accept: (send, recv) as the page sees them.
        pub fn finish(&self, accept: &Value) -> Session {
            let device = key32(accept["pub"].as_str().unwrap()).unwrap();
            let page = key32(&self.public).unwrap();
            let shared = self.secret.diffie_hellman(&PublicKey::from(device));
            let (page_to_device, device_to_page) = derive(shared.as_bytes(), &page, &device);
            Session {
                send: page_to_device,
                recv: device_to_page,
                send_n: 0,
                recv_n: 0,
            }
        }
    }

    #[test]
    fn handshake_and_frames() {
        let home = std::env::temp_dir().join(format!("webacp-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        // SAFETY: tests in this module do not read the environment concurrently.
        unsafe { std::env::set_var("WEBACP_HOME", &home) };
        let identity = crate::device::home::Home::locate()
            .unwrap()
            .identity()
            .unwrap();
        let browser = SigningKey::from_bytes(&[3u8; 32]);
        let browser_key = auth::b64(&browser.verifying_key().to_bytes());

        let page = Page::new();
        let offer_sig = auth::b64(
            &browser
                .sign(auth::e2e_offer_text(&identity.device, &page.public).as_bytes())
                .to_bytes(),
        );
        let offer = json!({ "pub": page.public, "sig": offer_sig });

        // A stranger's signature is refused.
        let stranger = auth::b64(
            &SigningKey::from_bytes(&[4u8; 32])
                .verifying_key()
                .to_bytes(),
        );
        assert!(accept(&identity, &stranger, &offer).is_err());

        let (mut device_side, accepted) = accept(&identity, &browser_key, &offer).unwrap();
        // The page checks the device's signature with the device key.
        let accept_text = auth::e2e_accept_text(
            &identity.device,
            &page.public,
            accepted["pub"].as_str().unwrap(),
        );
        assert!(auth::verify(
            &identity.public,
            &accept_text,
            accepted["sig"].as_str().unwrap()
        ));
        let mut page_side = page.finish(&accepted);

        let frame: Value = serde_json::from_str(&page_side.seal("{\"hello\":1}")).unwrap();
        assert_eq!(frame["method"], METHOD);
        assert!(
            !frame.to_string().contains("hello"),
            "the relay sees no plaintext"
        );
        assert_eq!(device_side.open(&frame["params"]).unwrap(), "{\"hello\":1}");
        // Replayed frame: refused.
        assert!(device_side.open(&frame["params"]).is_err());
        // Other direction.
        let back: Value = serde_json::from_str(&device_side.seal("pong")).unwrap();
        assert_eq!(page_side.open(&back["params"]).unwrap(), "pong");
        // Tampered frame: refused.
        let mut bad: Value = serde_json::from_str(&page_side.seal("x")).unwrap();
        let mut c = auth::unb64(bad["params"]["c"].as_str().unwrap()).unwrap();
        c[0] ^= 1;
        bad["params"]["c"] = json!(auth::b64(&c));
        assert!(device_side.open(&bad["params"]).is_err());
        std::fs::remove_dir_all(&home).unwrap();
    }
}
