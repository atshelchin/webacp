use super::*;

const KEY: &str = "AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM";
/// This computer's id, in the program key tests.
const DEVICE: &str = "mzuhvlpymk6xo3epygfy5h4o";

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
    let dir = std::env::temp_dir().join(format!("webacp-account-{name}-{}", std::process::id()));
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
    assert!(!revoke_key(&home, KEY).unwrap().is_empty());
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
    assert_eq!(revoke_before(&home, now_ms()).unwrap().len(), 1);
    assert!(
        admit(&home, &sub3, origin, other_key, Some(&grant2), "")
            .await
            .unwrap_err()
            .contains("revocation")
    );
}

// --- program keys (§2.10) ---

fn use_message(
    address: &str,
    origin: &str,
    key: &str,
    label: &str,
    issued: &str,
    until: &str,
) -> String {
    SignIn {
        domain: "sub3.dev".into(),
        address: checksum(address).unwrap(),
        statement: format!("Sign in to {origin} with sub3, and let its \"{label}\" key, which may be used outside this browser, act for you there until {until}."),
        uri: "https://sub3.dev/login".into(),
        chain_id: 5042,
        nonce: "n".repeat(64),
        issued_at: issued.into(),
        expiration: Some(until.into()),
        resources: vec![
            origin.into(),
            format!("urn:sub3:key:ed25519:{key}"),
            format!("urn:sub3:key-use:{label}"),
        ],
    }
    .text()
}

/// A real Ed25519 public key (a program can sign with it).
fn ed_key(n: u8) -> String {
    webacp_proto::auth::b64(
        &ed25519_dalek::SigningKey::from_bytes(&[n; 32])
            .verifying_key()
            .to_bytes(),
    )
}

/// The relay, as the tests see it: what it was asked, and whether it says no.
#[derive(Default)]
struct FakeRelay {
    refuse: bool,
    calls: std::sync::Mutex<Vec<String>>,
    /// Done while the relay is asked to register (another process or
    /// channel changing things meanwhile).
    meanwhile: Option<Box<dyn Fn() + Send + Sync>>,
}

impl FakeRelay {
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

impl Registry for FakeRelay {
    async fn register(&self, key: &str, name: &str) -> anyhow::Result<()> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("register {key} {name}"));
        if let Some(meanwhile) = &self.meanwhile {
            meanwhile();
        }
        if self.refuse {
            bail!("the relay said no");
        }
        Ok(())
    }

    async fn unregister(&self, key: &str) -> anyhow::Result<()> {
        self.calls.lock().unwrap().push(format!("unregister {key}"));
        Ok(())
    }
}

fn owned_home(name: &str, address: &str) -> Home {
    let home = temp_home(name);
    home.save_owner(Some(&Owner {
        owner: address.to_string(),
        since: 0,
        sub3: "https://sub3.dev".into(),
        token: None,
    }))
    .unwrap();
    home
}

#[test]
fn concurrent_account_edits_keep_both_updates_and_readers_see_whole_files() {
    let home = owned_home("concurrent-grants", "owner");
    let grants = ["a", "b"].map(|key| Grant {
        key: key.into(),
        origin: "https://app.example".into(),
        owner: "owner".into(),
        issued: 1,
        expires: u64::MAX,
        label: "phone".into(),
        kind: Kind::Browser,
        name: String::new(),
        first_used: 1,
        last_used: 0,
    });
    home.save_grants(&grants).unwrap();
    let start = std::sync::Barrier::new(3);
    std::thread::scope(|scope| {
        for index in 0..2 {
            let writer = Home::at(home.dir().to_owned());
            let start = &start;
            scope.spawn(move || {
                start.wait();
                for _ in 0..16 {
                    change_grants(&writer, |entries| {
                        entries[index].last_used += 1;
                        std::thread::yield_now();
                        Ok(())
                    })
                    .unwrap();
                }
            });
        }
        start.wait();
        for _ in 0..64 {
            assert_eq!(home.grants().unwrap().len(), 2);
            std::thread::yield_now();
        }
    });
    assert!(home.grants().unwrap().iter().all(|g| g.last_used == 16));
    std::fs::remove_dir_all(home.dir()).unwrap();
}

#[test]
fn a_late_relay_response_cannot_restore_a_logout_or_replace_a_newer_login() {
    let home = temp_home("late-owner");
    let sign_in = Owner {
        owner: "wallet".into(),
        since: 1,
        sub3: "test".into(),
        token: Some("old".into()),
    };
    home.save_owner(Some(&sign_in)).unwrap();
    home.sign_out().unwrap();
    home.owner_reported(sign_in.clone()).unwrap();
    assert!(home.owner().unwrap().is_none());

    let newer = Owner {
        since: 2,
        token: Some("new".into()),
        ..sign_in.clone()
    };
    home.save_owner(Some(&newer)).unwrap();
    home.owner_reported(sign_in).unwrap();
    assert_eq!(home.owner().unwrap().as_ref(), Some(&newer));
    home.owner_reported(newer).unwrap();
    assert!(home.owner().unwrap().unwrap().token.is_none());
    std::fs::remove_dir_all(home.dir()).unwrap();
}

fn test_sub3() -> Sub3 {
    Sub3 {
        rpc: "http://127.0.0.1:9".into(),
        ..Sub3::production()
    }
}

/// A program key's permission, signed now (`ago` seconds back) for `days`.
fn program_grant_for(
    wallet_key: &k256::ecdsa::SigningKey,
    address: &str,
    origin: &str,
    key: &str,
    ago: u64,
    days: u64,
) -> Value {
    let issued = now_ms() / 1000 - ago;
    let message = use_message(
        address,
        origin,
        key,
        &program_use(DEVICE),
        &format_time(issued),
        &format_time(issued + days * 86_400),
    );
    json!({ "message": message, "signature": sign(wallet_key, &message) })
}

#[test]
fn keys_with_a_use_label_are_sub3s_general_form() {
    let (_, address) = wallet();
    let origin = "https://app.example";
    let text = use_message(
        &address,
        origin,
        KEY,
        "program",
        "2026-12-11T10:00:00Z",
        "2027-01-10T10:00:00Z",
    );
    // The statement exactly as the contract writes it.
    assert!(text.contains("\n\nSign in to https://app.example with sub3, and let its \"program\" key, which may be used outside this browser, act for you there until 2027-01-10T10:00:00Z.\n\nURI: https://sub3.dev/login\n"));
    assert!(text.ends_with(&format!(
        "Resources:\n- https://app.example\n- urn:sub3:key:ed25519:{KEY}\n- urn:sub3:key-use:program"
    )));
    let sign_in = parse(&text).unwrap();
    assert_eq!(sign_in.form(), Form::Use);
    assert_eq!(sign_in.key(), Some(KEY));
    assert_eq!(sign_in.key_use(), Some("program"));
    assert_eq!(sign_in.audience(), origin);

    // Any label sub3 takes parses; WebACP requires its own elsewhere.
    for label in [
        "ci",
        "a",
        "x9",
        "build-bot",
        "program",
        &program_use(DEVICE),
        &"a".repeat(32),
    ] {
        let other = use_message(
            &address,
            origin,
            KEY,
            label,
            "2026-12-11T10:00:00Z",
            "2027-01-10T10:00:00Z",
        );
        assert_eq!(parse(&other).unwrap().key_use(), Some(label), "{label}");
    }
    // Labels sub3 does not take.
    for label in ["", "-ci", "ci-", "CI", "a_b", "a b", "é", &"a".repeat(33)] {
        let other = use_message(
            &address,
            origin,
            KEY,
            label,
            "2026-12-11T10:00:00Z",
            "2027-01-10T10:00:00Z",
        );
        assert!(parse(&other).is_none(), "{label:?}");
    }
    // The statement must name the label of the resource.
    assert!(parse(&text.replace("urn:sub3:key-use:program", "urn:sub3:key-use:ci")).is_none());
    assert!(parse(&text.replace("its \"program\" key", "its \"ci\" key")).is_none());
    // A browser key's statement with a use resource, and the other way round.
    let browser = grant_message(
        &address,
        origin,
        KEY,
        "2026-12-11T10:00:00Z",
        "2027-01-10T10:00:00Z",
    );
    assert!(parse(&format!("{browser}\n- urn:sub3:key-use:program")).is_none());
    assert!(parse(&text.replace("\n- urn:sub3:key-use:program", "")).is_none());
    assert_eq!(parse(&browser).unwrap().form(), Form::Browser);
    // A fourth resource, a line more, no end, another third resource.
    assert!(parse(&format!("{text}\n- urn:sub3:key-use:program")).is_none());
    assert!(parse(&format!("{text}\n")).is_none());
    assert!(parse(&text.replace("Expiration Time: 2027-01-10T10:00:00Z\n", "")).is_none());
    assert!(parse(&text.replace("urn:sub3:key-use:program", "urn:sub3:key-use")).is_none());
    assert!(parse(&text.replace("urn:sub3:key-use:program", "https://other.example")).is_none());
}

#[tokio::test]
async fn a_signature_for_one_purpose_never_passes_for_another() {
    let (wallet_key, address) = wallet();
    let sub3 = test_sub3();
    let origin = "https://app.example";
    let home = owned_home("purposes", &address);
    let relay = FakeRelay::default();
    let key = ed_key(5);
    let now = now_ms() / 1000;

    // A program key's permission is not a browser's: the e2e offer refuses it.
    let program = program_grant_for(&wallet_key, &address, origin, &key, 60, 30);
    let refused = admit(&home, &sub3, origin, &key, Some(&program), "")
        .await
        .unwrap_err();
    assert!(
        refused.contains("does not let this browser's key"),
        "{refused}"
    );
    // Nor any other use label.
    let ci = use_message(
        &address,
        origin,
        &key,
        "ci",
        &format_time(now - 60),
        &format_time(now + 86_400),
    );
    let ci = json!({ "message": ci, "signature": sign(&wallet_key, &ci) });
    assert!(
        admit(&home, &sub3, origin, &key, Some(&ci), "")
            .await
            .is_err()
    );

    // A browser key's permission (a sub3 that knows no `use`) is not a program key's.
    let browser = grant_message(
        &address,
        origin,
        &key,
        &format_time(now - 60),
        &format_time(now - 60 + KEY_LIFETIME_S),
    );
    let browser = json!({ "message": browser, "signature": sign(&wallet_key, &browser) });
    let refused = add_program_key(&home, &sub3, DEVICE, origin, "bot", &browser, &relay)
        .await
        .unwrap_err();
    assert!(refused.contains("cannot make program keys"), "{refused}");
    // A validly signed key for another use ("ci") is not a program key.
    let refused = add_program_key(&home, &sub3, DEVICE, origin, "bot", &ci, &relay)
        .await
        .unwrap_err();
    assert!(refused.contains("not for a program"), "{refused}");
    // A plain sign-in names no key.
    let plain = SignIn {
        statement: format!("Sign in to {origin} with sub3."),
        expiration: None,
        resources: vec![origin.into()],
        ..parse(browser["message"].as_str().unwrap()).unwrap()
    }
    .text();
    let plain = json!({ "message": plain, "signature": sign(&wallet_key, &plain) });
    assert!(
        add_program_key(&home, &sub3, DEVICE, origin, "bot", &plain, &relay)
            .await
            .is_err()
    );
    // Nothing reached the relay, nothing was kept.
    assert!(relay.calls().is_empty());
    assert!(home.grants().unwrap().is_empty());

    // The program key made, a browser cannot use it, even with a browser permission for it.
    add_program_key(&home, &sub3, DEVICE, origin, "bot", &program, &relay)
        .await
        .unwrap();
    let browser_for_it = grant_message(
        &address,
        origin,
        &key,
        &format_time(now - 60),
        &format_time(now - 60 + KEY_LIFETIME_S),
    );
    let browser_for_it =
        json!({ "message": browser_for_it, "signature": sign(&wallet_key, &browser_for_it) });
    let refused = admit(&home, &sub3, origin, &key, Some(&browser_for_it), "")
        .await
        .unwrap_err();
    assert!(refused.contains("made for a program"), "{refused}");
    assert!(admit(&home, &sub3, origin, &key, None, "").await.is_err());
}

#[tokio::test]
async fn making_a_program_key() {
    let (wallet_key, address) = wallet();
    let sub3 = test_sub3();
    let origin = "https://app.example";
    let relay = FakeRelay::default();
    let key = ed_key(6);
    let grant = program_grant_for(&wallet_key, &address, origin, &key, 60, 90);

    // No owner.
    let home = temp_home("keys-no-owner");
    let refused = add_program_key(&home, &sub3, DEVICE, origin, "bot", &grant, &relay)
        .await
        .unwrap_err();
    assert!(refused.contains("no owner"), "{refused}");

    let home = owned_home("keys", &address);
    let refuses = async |name: &str, grant: &Value, words: &str| {
        let refused = add_program_key(&home, &sub3, DEVICE, origin, name, grant, &relay)
            .await
            .unwrap_err();
        assert!(refused.contains(words), "{words:?} not in {refused:?}");
    };
    // The name: a label, 1 to 80 characters, no control characters.
    refuses("", &grant, "name").await;
    refuses(" \n\t\u{1b} ", &grant, "name").await;
    refuses(&"x".repeat(81), &grant, "name").await;
    // Not from this sub3; another wallet; another site.
    let sandbox = Sub3 {
        rpc: "http://127.0.0.1:9".into(),
        ..Sub3::at("https://sub3.dev/sandbox", 5042, "")
    };
    let refused = add_program_key(&home, &sandbox, DEVICE, origin, "bot", &grant, &relay)
        .await
        .unwrap_err();
    assert!(refused.contains("not from"), "{refused}");
    let stranger = k256::ecdsa::SigningKey::from_bytes(&[0x22u8; 32].into()).unwrap();
    let stranger_address = format!(
        "0x{}",
        hex(
            &Keccak256::digest(&stranger.verifying_key().to_encoded_point(false).as_bytes()[1..])
                [12..]
        )
    );
    let theirs = program_grant_for(&stranger, &stranger_address, origin, &key, 60, 30);
    refuses("bot", &theirs, "not from this computer's owner").await;
    // A page of origin A cannot make a key for origin B.
    let for_b = program_grant_for(&wallet_key, &address, "https://b.example", &key, 60, 30);
    refuses("bot", &for_b, "another website").await;
    // The owner's address on a message signed by someone else.
    let forged = json!({ "message": grant["message"], "signature": sign(&stranger, grant["message"].as_str().unwrap()) });
    refuses("bot", &forged, "signature").await;
    // Not a usable key.
    let zero = program_grant_for(&wallet_key, &address, origin, &"A".repeat(43), 60, 30);
    refuses("bot", &zero, "usable Ed25519").await;
    // Too old (a replayed signature), from the future, too long, expired.
    refuses(
        "bot",
        &program_grant_for(&wallet_key, &address, origin, &key, 11 * 60, 30),
        "fresh",
    )
    .await;
    let now = now_ms() / 1000;
    let future = use_message(
        &address,
        origin,
        &key,
        &program_use(DEVICE),
        &format_time(now + 3600),
        &format_time(now + 7200),
    );
    refuses(
        "bot",
        &json!({ "message": future, "signature": sign(&wallet_key, &future) }),
        "fresh",
    )
    .await;
    refuses(
        "bot",
        &program_grant_for(&wallet_key, &address, origin, &key, 60, 367),
        "366 days",
    )
    .await;
    let ended = use_message(
        &address,
        origin,
        &key,
        &program_use(DEVICE),
        &format_time(now - 120),
        &format_time(now - 60),
    );
    refuses(
        "bot",
        &json!({ "message": ended, "signature": sign(&wallet_key, &ended) }),
        "expired",
    )
    .await;
    // Before "everything before".
    revoke_before(&home, now_ms()).unwrap();
    refuses("bot", &grant, "before a revocation").await;
    home.save_revoked(&Revoked::default()).unwrap();
    // The relay was never asked.
    assert!(relay.calls().is_empty());

    // 366 days is allowed; the name is cleaned.
    let year = program_grant_for(&wallet_key, &address, origin, &key, 60, 366);
    let made = add_program_key(
        &home,
        &sub3,
        DEVICE,
        origin,
        "  \u{1b}[31mbuild\u{202e} bot\n",
        &year,
        &relay,
    )
    .await
    .unwrap();
    assert_eq!(made.name, "[31mbuild bot");
    assert_eq!(
        (made.kind, made.origin.as_str(), made.key.as_str()),
        (Kind::Program, origin, key.as_str())
    );
    assert_eq!(made.expires - made.issued, 366 * 86_400 * 1000);
    assert_eq!((made.first_used, made.last_used), (0, 0));
    assert_eq!(relay.calls(), vec![format!("register {key} [31mbuild bot")]);
    assert_eq!(home.grants().unwrap(), vec![made.clone()]);
    assert_eq!(program_grant(&home, &key), Some(made.clone()));

    // The same key again (a replay within the ten minutes), or one already paired or revoked.
    refuses("bot", &year, "already known").await;
    let paired = ed_key(7);
    home.save_pairings(&[crate::device::home::Pairing {
        key: paired.clone(),
        origin: None,
        name: "p".into(),
        created: 0,
        encrypted: false,
    }])
    .unwrap();
    refuses(
        "bot",
        &program_grant_for(&wallet_key, &address, origin, &paired, 60, 30),
        "already known",
    )
    .await;
    let gone = ed_key(8);
    revoke_key(&home, &gone).unwrap();
    refuses(
        "bot",
        &program_grant_for(&wallet_key, &address, origin, &gone, 60, 30),
        "revoked",
    )
    .await;

    // At most 20 live keys per origin; other origins are counted apart.
    let mut grants = home.grants().unwrap();
    for i in 0..19u8 {
        grants.push(Grant {
            key: format!("k{i}"),
            ..made.clone()
        });
    }
    home.save_grants(&grants).unwrap();
    refuses(
        "bot",
        &program_grant_for(&wallet_key, &address, origin, &ed_key(9), 60, 30),
        "20 program keys",
    )
    .await;
    let other = program_grant_for(
        &wallet_key,
        &address,
        "https://other.example",
        &ed_key(9),
        60,
        30,
    );
    add_program_key(
        &home,
        &sub3,
        DEVICE,
        "https://other.example",
        "bot",
        &other,
        &relay,
    )
    .await
    .unwrap();
    // An expired one does not count.
    grants[1].expires = 1;
    home.save_grants(&grants).unwrap();
    add_program_key(
        &home,
        &sub3,
        DEVICE,
        origin,
        "bot",
        &program_grant_for(&wallet_key, &address, origin, &ed_key(10), 60, 30),
        &relay,
    )
    .await
    .unwrap();
}

#[tokio::test]
async fn nothing_is_kept_unless_the_relay_has_it() {
    let (wallet_key, address) = wallet();
    let sub3 = test_sub3();
    let origin = "https://app.example";
    let key = ed_key(11);
    let grant = program_grant_for(&wallet_key, &address, origin, &key, 60, 30);

    // The relay refuses or cannot be reached: nothing kept, and in case
    // it registered the key before its answer was lost, it is asked to
    // forget it.
    let home = owned_home("relay-no", &address);
    let relay = FakeRelay {
        refuse: true,
        ..FakeRelay::default()
    };
    let refused = add_program_key(&home, &sub3, DEVICE, origin, "bot", &grant, &relay)
        .await
        .unwrap_err();
    assert!(refused.contains("relay did not take"), "{refused}");
    assert_eq!(
        relay.calls(),
        vec![format!("register {key} bot"), format!("unregister {key}")]
    );
    assert!(home.grants().unwrap().is_empty());

    // The relay took it, then the owner signed out meanwhile: undone at the relay, nothing kept.
    let home = std::sync::Arc::new(owned_home("relay-then", &address));
    let during = home.clone();
    let relay = FakeRelay {
        meanwhile: Some(Box::new(move || during.save_owner(None).unwrap())),
        ..FakeRelay::default()
    };
    let refused = add_program_key(&home, &sub3, DEVICE, origin, "bot", &grant, &relay)
        .await
        .unwrap_err();
    assert!(refused.contains("nothing was kept"), "{refused}");
    assert_eq!(
        relay.calls(),
        vec![format!("register {key} bot"), format!("unregister {key}")]
    );
    assert!(home.grants().unwrap().is_empty());

    // The relay took it, then grants.json could not be written: the same.
    let home = std::sync::Arc::new(owned_home("relay-unwritable", &address));
    let during = home.clone();
    let relay = FakeRelay {
        meanwhile: Some(Box::new(move || {
            std::fs::create_dir_all(during.dir().join("grants.json")).unwrap()
        })),
        ..FakeRelay::default()
    };
    assert!(
        add_program_key(&home, &sub3, DEVICE, origin, "bot", &grant, &relay)
            .await
            .is_err()
    );
    assert_eq!(
        relay.calls(),
        vec![format!("register {key} bot"), format!("unregister {key}")]
    );
}

#[tokio::test]
async fn a_global_revocation_during_program_registration_rolls_it_back() {
    let (wallet_key, address) = wallet();
    let home = std::sync::Arc::new(owned_home("relay-revoked", &address));
    let during = home.clone();
    let relay = FakeRelay {
        meanwhile: Some(Box::new(move || {
            revoke_before(&during, now_ms()).unwrap();
        })),
        ..FakeRelay::default()
    };
    let key = ed_key(71);
    let origin = "https://app.example";
    let grant = program_grant_for(&wallet_key, &address, origin, &key, 60, 90);
    assert!(
        add_program_key(&home, &test_sub3(), DEVICE, origin, "bot", &grant, &relay)
            .await
            .is_err()
    );
    assert_eq!(
        relay.calls(),
        vec![format!("register {key} bot"), format!("unregister {key}")]
    );
    assert!(home.grants().unwrap().is_empty());
    std::fs::remove_dir_all(home.dir()).unwrap();
}

#[tokio::test]
async fn an_unreadable_revocation_list_cannot_admit_remembered_keys() {
    let (wallet_key, address) = wallet();
    let home = owned_home("bad-revocations", &address);
    let origin = "https://app.example";
    let key = ed_key(72);
    let grant = program_grant_for(&wallet_key, &address, origin, &key, 60, 90);
    let program = add_program_key(
        &home,
        &test_sub3(),
        DEVICE,
        origin,
        "bot",
        &grant,
        &FakeRelay::default(),
    )
    .await
    .unwrap();
    let browser = Grant {
        kind: Kind::Browser,
        key: KEY.into(),
        ..program.clone()
    };
    home.save_grants(&[program.clone(), browser]).unwrap();
    assert!(
        admit(&home, &test_sub3(), origin, KEY, None, "")
            .await
            .is_ok()
    );
    assert!(program_still_allowed(&home, &program).is_ok());
    std::fs::write(home.dir().join("revoked.json"), "{").unwrap();
    assert!(
        admit(&home, &test_sub3(), origin, KEY, None, "")
            .await
            .is_err()
    );
    assert!(program_still_allowed(&home, &program).is_err());
    std::fs::remove_dir_all(home.dir()).unwrap();
}

#[tokio::test]
async fn program_keys_end_and_are_revoked() {
    let (wallet_key, address) = wallet();
    let sub3 = test_sub3();
    let origin = "https://app.example";
    let home = owned_home("program-end", &address);
    let relay = FakeRelay::default();
    let (a, b, c) = (ed_key(12), ed_key(13), ed_key(14));
    for key in [&a, &b, &c] {
        let grant = program_grant_for(&wallet_key, &address, origin, key, 60, 90);
        add_program_key(&home, &sub3, DEVICE, origin, "bot", &grant, &relay)
            .await
            .unwrap();
    }
    let made = program_grant(&home, &a).unwrap();
    assert!(program_still_allowed(&home, &made).is_ok());
    assert!(note_program_use(&home, &a).is_some());
    let used = program_grant(&home, &a).unwrap();
    assert!(used.first_used > 0 && used.last_used >= used.first_used);

    // Expired: not let in, and the channel's check says so.
    let mut grants = home.grants().unwrap();
    grants.iter_mut().find(|g| g.key == a).unwrap().expires = now_ms() - 1;
    home.save_grants(&grants).unwrap();
    assert_eq!(program_grant(&home, &a), None);
    let expired = Grant {
        expires: now_ms() - 1,
        ..made.clone()
    };
    assert!(
        program_still_allowed(&home, &expired)
            .unwrap_err()
            .contains("expired")
    );
    assert_eq!(
        ended_program_keys(&home)
            .iter()
            .map(|g| &g.key)
            .collect::<Vec<_>>(),
        vec![&a]
    );
    forget(&home, &a, made.issued).unwrap();
    assert!(home.grants().unwrap().iter().all(|g| g.key != a));

    // Revoked by key: gone, refused for at least as long as it would have lasted.
    let b_grant = program_grant(&home, &b).unwrap();
    let gone = revoke_key(&home, &b).unwrap();
    assert_eq!(gone, vec![b_grant.clone()]);
    assert_eq!(program_grant(&home, &b), None);
    assert!(
        program_still_allowed(&home, &b_grant)
            .unwrap_err()
            .contains("revoked")
    );
    assert!(home.revoked().unwrap().keys[&b] >= b_grant.expires);
    // The original 90-day grant is gone. Retrying must not replace its
    // refusal period with the shorter default for unknown keys.
    assert!(revoke_key(&home, &b).unwrap().is_empty());
    assert!(home.revoked().unwrap().keys[&b] >= b_grant.expires);

    // "Everything before now": program keys go too.
    let c_grant = program_grant(&home, &c).unwrap();
    assert_eq!(
        revoke_before(&home, now_ms()).unwrap(),
        vec![c_grant.clone()]
    );
    assert_eq!(program_grant(&home, &c), None);

    // Another owner: none of the old owner's keys count.
    let d = ed_key(15);
    let grant = program_grant_for(&wallet_key, &address, origin, &d, 0, 90);
    home.save_revoked(&Revoked::default()).unwrap();
    add_program_key(&home, &sub3, DEVICE, origin, "bot", &grant, &relay)
        .await
        .unwrap();
    let d_grant = program_grant(&home, &d).unwrap();
    home.save_owner(Some(&Owner {
        owner: "0x1111111111111111111111111111111111111111".into(),
        since: 0,
        sub3: sub3.base.clone(),
        token: None,
    }))
    .unwrap();
    assert_eq!(program_grant(&home, &d), None);
    assert!(program_still_allowed(&home, &d_grant).is_err());
    // A grant issued in the same second to a new owner cannot transfer
    // a running channel, even if the key and app are identical.
    let replacement = Grant {
        owner: home.owner().unwrap().unwrap().owner,
        ..d_grant.clone()
    };
    home.save_grants(std::slice::from_ref(&replacement))
        .unwrap();
    assert!(program_still_allowed(&home, &replacement).is_ok());
    assert!(program_still_allowed(&home, &d_grant).is_err());
    home.save_owner(None).unwrap();
    assert_eq!(program_grant(&home, &d), None);
}

#[test]
fn grants_files_from_before_program_keys_load() {
    let home = temp_home("old-grants");
    std::fs::write(
        home.dir().join("grants.json"),
        r#"[{"key":"k","origin":"https://a.example","owner":"0xab","issued":1,"expires":2,"label":"Chrome","first_used":1,"last_used":2}]"#,
    )
    .unwrap();
    let grants = home.grants().unwrap();
    assert_eq!(grants[0].kind, Kind::Browser);
    assert_eq!(grants[0].name, "");
    // Written back, a browser grant says what it is and has no name.
    home.save_grants(&grants).unwrap();
    let text = std::fs::read_to_string(home.dir().join("grants.json")).unwrap();
    assert!(
        text.contains("\"kind\": \"browser\"") && !text.contains("\"name\""),
        "{text}"
    );
}

#[tokio::test]
async fn a_program_key_is_for_this_computer_only() {
    let (wallet_key, address) = wallet();
    let sub3 = test_sub3();
    let origin = "https://app.example";
    let home = owned_home("this-computer", &address);
    let relay = FakeRelay::default();
    let now = now_ms() / 1000;
    let signed = |key: &str, label: &str| {
        let message = use_message(
            &address,
            origin,
            key,
            label,
            &format_time(now - 60),
            &format_time(now + 86_400),
        );
        json!({ "message": message, "signature": sign(&wallet_key, &message) })
    };
    let refused = async |grant: &Value, words: &str| {
        let reason = add_program_key(&home, &sub3, DEVICE, origin, "bot", grant, &relay)
            .await
            .unwrap_err();
        assert!(reason.contains(words), "{words:?} not in {reason:?}");
    };
    let key = ed_key(20);
    // Plain `program` names no computer; another computer's id; another use.
    refused(&signed(&key, "program"), "without a computer").await;
    refused(
        &signed(&key, &program_use("aaaaaaaaaaaaaaaaaaaaaaaa")),
        "another computer",
    )
    .await;
    refused(&signed(&key, "ci"), "not for a program key").await;
    assert!(relay.calls().is_empty() && home.grants().unwrap().is_empty());
    // The same signature, valid for the other computer, is refused here
    // even though that computer would take it.
    let for_other = signed(&key, &program_use("aaaaaaaaaaaaaaaaaaaaaaaa"));
    assert!(
        add_program_key(
            &home,
            &sub3,
            "aaaaaaaaaaaaaaaaaaaaaaaa",
            origin,
            "bot",
            &for_other,
            &relay
        )
        .await
        .is_ok()
    );
    // This computer's own id: taken.
    let made = add_program_key(
        &home,
        &sub3,
        DEVICE,
        origin,
        "bot",
        &signed(&ed_key(21), &program_use(DEVICE)),
        &relay,
    )
    .await
    .unwrap();
    assert_eq!(made.kind, Kind::Program);
}

#[tokio::test]
async fn the_first_use_of_a_program_key_is_told_once() {
    let (wallet_key, address) = wallet();
    let sub3 = test_sub3();
    let origin = "https://app.example";
    let home = owned_home("first-use", &address);
    let relay = FakeRelay::default();
    let key = ed_key(22);
    let grant = program_grant_for(&wallet_key, &address, origin, &key, 60, 30);
    add_program_key(
        &home,
        &sub3,
        DEVICE,
        origin,
        "night\u{1b}[2Jly",
        &grant,
        &relay,
    )
    .await
    .unwrap();
    // First use: the grant, for the notice.
    let first = note_program_use(&home, &key).expect("the first use is told");
    assert!(first.first_used > 0);
    assert_eq!(
        first_use_notice(&first),
        format!(
            "A program started using the key \"night[2Jly\" of {origin}. Revoke: webacp revoke {}",
            &key[..8]
        )
    );
    // Later uses: nothing to tell; the last use still moves.
    let before = program_grant(&home, &key).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(5));
    assert_eq!(note_program_use(&home, &key), None);
    assert_eq!(note_program_use(&home, &key), None);
    let after = program_grant(&home, &key).unwrap();
    assert_eq!(after.first_used, before.first_used);
    assert!(after.last_used > before.last_used);
    // Not a program key: nothing.
    assert_eq!(note_program_use(&home, &ed_key(23)), None);
}

#[test]
fn labels_are_shown_without_escapes() {
    assert_eq!(clean_label("\u{1b}]0;owned\u{7}build"), "]0;ownedbuild");
    assert_eq!(clean_label(" a\u{202e}b\u{2066} "), "ab");
    assert_eq!(clean_label("机器人 🤖"), "机器人 🤖");
}

// --- `webacp login`'s loopback address ---

/// A plain sign-in for `audience`, signed now with `key`, as sub3's page
/// hands it back (base64url JSON).
fn login_result(key: &k256::ecdsa::SigningKey, address: &str, audience: &str) -> String {
    let message = SignIn {
        domain: "sub3.dev".into(),
        address: checksum(address).unwrap(),
        statement: format!("Sign in to {audience} with sub3."),
        uri: "https://sub3.dev/login".into(),
        chain_id: 5042,
        nonce: "n".repeat(64),
        issued_at: format_time(now_ms() / 1000),
        expiration: None,
        resources: vec![audience.into()],
    }
    .text();
    let result =
        json!({ "siwe": { "message": message, "signature": sign(key, &message) }, "token": "t" });
    webacp_proto::auth::b64(result.to_string().as_bytes())
}

fn percent_decode(text: &str) -> String {
    let mut out = Vec::new();
    let mut bytes = text.bytes();
    while let Some(b) = bytes.next() {
        if b == b'%' {
            let hex: String = [bytes.next().unwrap(), bytes.next().unwrap()]
                .iter()
                .map(|&c| c as char)
                .collect();
            out.push(u8::from_str_radix(&hex, 16).unwrap());
        } else {
            out.push(b);
        }
    }
    String::from_utf8(out).unwrap()
}

#[tokio::test]
async fn only_the_sign_in_page_hands_back_the_result() {
    let dir = temp_home("login").dir().to_path_buf();
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let task = {
        let dir = dir.clone();
        tokio::spawn(async move {
            login_with(&Home::at(dir), &test_sub3(), move |url| {
                let _ = tx.send(url.to_string());
            })
            .await
        })
    };
    let url = rx.await.unwrap();
    let back = percent_decode(url.split("return=").nth(1).unwrap());
    let origin = back.splitn(4, '/').take(3).collect::<Vec<_>>().join("/");
    assert!(origin.starts_with("http://127.0.0.1:"), "{origin}");
    let http = reqwest::Client::new();

    // Another website open in the browser meanwhile: a simple cross-origin
    // POST (no preflight) with its own wallet's signature for this address.
    let stranger = k256::ecdsa::SigningKey::from_bytes(&[0x22u8; 32].into()).unwrap();
    let point = stranger.verifying_key().to_encoded_point(false);
    let stranger_address = format!(
        "0x{}",
        hex(&Keccak256::digest(&point.as_bytes()[1..])[12..])
    );
    let forged = login_result(&stranger, &stranger_address, &origin);
    let _ = http
        .post(format!("{origin}/result"))
        .header("Origin", "https://evil.example")
        .header("Content-Type", "text/plain")
        .body(forged.clone())
        .send()
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(
        Home::at(dir.clone()).owner().unwrap().is_none(),
        "a cross-origin page made itself the owner"
    );
    assert!(!task.is_finished(), "a cross-origin page ended the sign-in");

    // Even knowing the return address (sub3 sees it): only the callback
    // page's own request counts, as JSON, with the nonce it was served.
    let result_url = back.replace("/callback", "/result");
    let as_json =
        |result: &str, nonce: &str| json!({ "result": result, "nonce": nonce }).to_string();
    let post = |origin: &str, site: &str, kind: &str, body: String| {
        http.post(&result_url)
            .header("Origin", origin)
            .header("Sec-Fetch-Site", site)
            .header("Content-Type", kind)
            .body(body)
            .send()
    };
    let refused = |origin: &str, site: &str, kind: &str, nonce: &str| {
        post(origin, site, kind, as_json(&forged, nonce))
    };
    let status = |r: reqwest::Result<reqwest::Response>| r.unwrap().status().as_u16();
    let evil = "https://evil.example";
    let json_type = "application/json";
    assert_eq!(
        status(refused(evil, "cross-site", json_type, "x").await),
        403
    );
    assert_eq!(
        status(refused(&origin, "cross-site", json_type, "x").await),
        403
    );
    assert_eq!(
        status(refused(&origin, "same-origin", "text/plain", "x").await),
        415
    );
    assert_eq!(
        status(refused(&origin, "same-origin", json_type, "x").await),
        403
    );
    assert!(!task.is_finished());

    // The callback page as the browser runs it.
    let page = http.get(&back).send().await.unwrap().text().await.unwrap();
    let nonce = page
        .split("const nonce = \"")
        .nth(1)
        .and_then(|rest| rest.split('"').next())
        .expect("the callback page carries its nonce")
        .to_string();
    assert!(nonce.len() >= 32);
    let (key, address) = wallet();
    let mine = as_json(&login_result(&key, &address, &origin), &nonce);
    assert_eq!(
        status(post(&origin, "same-origin", json_type, mine).await),
        200
    );
    let (owner, _) = task.await.unwrap().unwrap();
    assert_eq!(owner.owner, address);

    // Then nobody is listening any more.
    let late = refused(&origin, "same-origin", json_type, &nonce).await;
    assert!(late.is_err() || !late.unwrap().status().is_success());
    assert_eq!(Home::at(dir).owner().unwrap().unwrap().owner, address);
}
