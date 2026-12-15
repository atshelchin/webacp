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
    let signature =
        p256::ecdsa::Signature::from_slice(&unb64(parts[2]).unwrap()).expect("r and s, 64 bytes");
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
    let said = |lang: &str| json!({ "v": 1, "kind": "task", "lang": lang, "body": "12 cards due" });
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
