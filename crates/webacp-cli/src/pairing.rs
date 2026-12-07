//! `webacp pair`, `webacp apps`, `webacp revoke` (`docs/DESIGN.md` §3.2,
//! §3.4, §4).

use std::io::{BufRead as _, Write as _};

use anyhow::{Context as _, bail};
use serde::Deserialize;
use serde_json::json;
use webacp_proto::auth::{self, code};

use crate::home::{Home, Pairing, http_base, now_ms};

#[derive(Deserialize)]
struct Info {
    /// None: a program (an app's server), not a web page.
    origin: Option<String>,
    #[serde(default)]
    name: String,
}

#[derive(Deserialize)]
struct Approved {
    key: String,
    origin: Option<String>,
    #[serde(default)]
    name: String,
    created: u64,
}

#[derive(Deserialize)]
struct ErrorBody {
    error: String,
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .user_agent(concat!("webacp/", env!("CARGO_PKG_VERSION")))
        .build()
        .expect("an HTTP client")
}

async fn failure(response: reqwest::Response) -> anyhow::Error {
    let status = response.status();
    match response.json::<ErrorBody>().await {
        Ok(body) => anyhow::anyhow!("{}", body.error),
        Err(_) => anyhow::anyhow!("the relay answered {status}"),
    }
}

/// Ask a yes/no question on the terminal; `default` when the answer is empty.
pub fn confirm(question: &str, default: bool) -> bool {
    eprint!("{question} {} ", if default { "[Y/n]" } else { "[y/N]" });
    let _ = std::io::stderr().flush();
    let mut answer = String::new();
    if std::io::stdin().lock().read_line(&mut answer).unwrap_or(0) == 0 {
        return false; // no terminal: never assume yes
    }
    match answer.trim().to_ascii_lowercase().as_str() {
        "" => default,
        "y" | "yes" => true,
        _ => false,
    }
}

/// Pair with the web app that showed `typed`. Returns whether it was paired.
/// `invited`: the page came through this device's own QR code (`webacp
/// link`), so Enter alone confirms.
pub async fn pair(home: &Home, relay: &str, typed: &str, yes: bool, invited: bool) -> anyhow::Result<bool> {
    let code = code::normalize(typed)
        .with_context(|| format!("{typed:?} is not a pairing code (8 letters and digits, like K7QM-2XPD)"))?;
    let base = http_base(relay);
    let identity = home.identity()?;
    let http = client();

    let response = http
        .get(format!("{base}/v1/pair/info"))
        .query(&[("code", code.as_str())])
        .send()
        .await
        .with_context(|| format!("cannot reach the relay at {base}"))?;
    if !response.status().is_success() {
        bail!("{}", failure(response).await);
    }
    let info: Info = response.json().await?;

    let p = crate::ui::Paint::err();
    let name = if info.name.is_empty() { String::new() } else { p.dim(&format!("  {}", info.name)) };
    let what = if info.origin.is_some() { "website" } else { "program" };
    eprintln!();
    match &info.origin {
        Some(origin) => eprintln!("  {}{name}", p.bold(origin)),
        None => {
            eprintln!("  {} calling itself {}", p.yellow("A program, not a web page,"), p.bold(&format!("{:?}", info.name)));
            eprintln!("  {}", p.dim("(an app's server; nothing proves the name: pair only if you started this)"));
        }
    }
    eprintln!("  wants to use the agents on this computer {}", p.dim(&format!("({}, device {})", crate::hostname(), identity.device)));
    eprintln!();
    eprintln!("  It can start agent sessions in the folders you share and talk to them.");
    eprintln!("  Sessions start in a mode where the agents ask before commands and file");
    eprintln!("  changes, and the {what} shows you those questions. It can also switch an");
    eprintln!("  agent to a mode that does not ask. Rules you set in your agents to allow");
    eprintln!("  things automatically apply to it too.");
    eprintln!();
    if invited {
        eprintln!("  It opened the link from your QR code just now.");
        eprintln!();
    }
    if !(yes || confirm(&format!("  Pair with this {what}?"), invited)) {
        let _ = http
            .post(format!("{base}/v1/pair/reject"))
            .json(&json!({ "code": code }))
            .send()
            .await;
        eprintln!("Not paired.");
        return Ok(false);
    }

    let ts = now_ms();
    let sig = identity.sign(&auth::approve_text(&code, &identity.device, ts));
    let response = http
        .post(format!("{base}/v1/pair/approve"))
        .json(&json!({ "code": code, "device": identity.device, "pub": identity.public, "name": crate::hostname(), "ts": ts, "sig": sig }))
        .send()
        .await?;
    if !response.status().is_success() {
        bail!("{}", failure(response).await);
    }
    let approved: Approved = response.json().await?;

    let mut pairings = home.pairings()?;
    pairings.retain(|p| p.key != approved.key);
    pairings.push(Pairing {
        key: approved.key,
        origin: approved.origin.clone(),
        name: approved.name,
        created: approved.created,
    });
    home.save_pairings(&pairings)?;
    let mut config = home.config()?;
    if config.relay.as_deref() != Some(relay) {
        config.relay = Some(relay.to_string());
        home.save_config(&config)?;
    }
    eprintln!();
    eprintln!("  {} Paired with {}", p.green("✓"), p.bold(&label(&approved.origin, &approved_name(&pairings))));
    eprintln!(
        "    Check code {}  {}",
        p.bold(&p.green(&auth::pairing_check_code(&pairings.last().expect("just added").key, &identity.public))),
        p.dim(&format!("the {what} shows the same six digits; if not, run `webacp revoke`"))
    );
    eprintln!();
    Ok(true)
}

fn approved_name(pairings: &[Pairing]) -> String {
    pairings.last().map(|p| p.name.clone()).unwrap_or_default()
}

/// How a pairing is shown: its origin, or `program "name"`.
pub fn label(origin: &Option<String>, name: &str) -> String {
    match origin {
        Some(origin) => origin.clone(),
        None => format!("program {name:?}"),
    }
}

/// `webacp link`: show a QR code (and link) that opens the web app on
/// another device and pairs it with this one; wait for it, then pair as
/// `webacp pair` does. Returns whether it was paired.
pub async fn link(home: &Home, relay: &str, app: &str, yes: bool) -> anyhow::Result<bool> {
    let identity = home.identity()?;
    let base = http_base(relay);
    let http = client();
    let ts = now_ms();
    let sig = identity.sign(&auth::invite_text(&identity.device, ts));
    let response = http
        .post(format!("{base}/v1/invite"))
        .json(&json!({ "device": identity.device, "pub": identity.public, "ts": ts, "sig": sig }))
        .send()
        .await
        .with_context(|| format!("cannot reach the relay at {base}"))?;
    if !response.status().is_success() {
        bail!("{}", failure(response).await);
    }
    let invite: serde_json::Value = response.json().await?;
    let id = invite["id"].as_str().context("the relay sent no invitation")?.to_string();

    let mut url = format!("{}#join={id}", app.trim_end_matches('/'));
    if relay != crate::DEFAULT_RELAY {
        url.push_str(&format!("&relay={relay}"));
    }
    let p = crate::ui::Paint::err();
    eprintln!();
    eprintln!("{}", qr(&url));
    eprintln!("  {}", p.bold("Scan with the phone, tablet or computer you want to use"));
    eprintln!("  {}", p.dim("or open this link in its browser:"));
    eprintln!();
    eprintln!("  {}", p.cyan(&url));
    eprintln!();
    eprintln!("  {}", p.dim("Waiting for it (10 minutes)… Ctrl-C to stop."));

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(600);
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        if std::time::Instant::now() > deadline {
            bail!("nobody opened the link in 10 minutes; run `webacp link` again");
        }
        let response = http.get(format!("{base}/v1/invite/status")).query(&[("id", id.as_str())]).send().await;
        let Ok(response) = response else { continue };
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            bail!("the invitation expired; run `webacp link` again");
        }
        let Ok(status) = response.json::<serde_json::Value>().await else { continue };
        if let Some(code) = status["code"].as_str() {
            return pair(home, relay, code, yes, true).await;
        }
    }
}

/// `text` as a QR code drawn with half blocks, for a terminal.
fn qr(text: &str) -> String {
    use qrcode::render::unicode::Dense1x2;
    match qrcode::QrCode::new(text.as_bytes()) {
        Ok(code) => code
            .render::<Dense1x2>()
            .dark_color(Dense1x2::Light)
            .light_color(Dense1x2::Dark)
            .quiet_zone(true)
            .build()
            .lines()
            .map(|line| format!("  {line}"))
            .collect::<Vec<_>>()
            .join("\n"),
        Err(_) => String::from("  (the link is too long for a QR code)"),
    }
}

pub fn list(home: &Home) -> anyhow::Result<()> {
    let paint = crate::ui::Paint::out();
    let pairings = home.pairings()?;
    println!();
    if pairings.is_empty() {
        println!("  {}", paint.dim("No web apps are paired with this computer. Pair one with `webacp pair <code>` or `webacp link`."));
        println!();
        return Ok(());
    }
    println!("  {}", paint.bold("Paired web apps"));
    println!();
    for p in &pairings {
        let name = if p.name.is_empty() || p.origin.is_none() { String::new() } else { p.name.clone() };
        println!(
            "  {} {:<34} {:<16} {}",
            paint.green("●"),
            label(&p.origin, &p.name),
            paint.dim(&name),
            paint.dim(&format!("since {} · key {}…", crate::ui::date(p.created), &p.key[..8.min(p.key.len())]))
        );
    }
    println!();
    println!("  {}", paint.dim("Unpair one with `webacp revoke <origin>`."));
    println!();
    Ok(())
}

/// Remove the pairings matching `which` (an origin, a program's name, or
/// the start of a key) here and at the relay, which disconnects their pages
/// at once.
pub async fn revoke(home: &Home, relay: Option<&str>, which: &str) -> anyhow::Result<()> {
    let mut pairings = home.pairings()?;
    let (gone, kept): (Vec<_>, Vec<_>) = pairings
        .drain(..)
        .partition(|p| {
            p.origin.as_deref() == Some(which)
                || (p.origin.is_none() && p.name == which)
                || (which.len() >= 6 && p.key.starts_with(which))
        });
    if gone.is_empty() {
        bail!("no pairing matches {which:?} (see `webacp apps`)");
    }
    // Locally first: from now on the device refuses these browsers.
    home.save_pairings(&kept)?;
    for p in &gone {
        eprintln!("Revoked {} (key {}…).", label(&p.origin, &p.name), &p.key[..8.min(p.key.len())]);
    }
    let Some(relay) = relay else {
        eprintln!("No relay is configured, so only this device forgets the pairing.");
        return Ok(());
    };
    let identity = home.identity()?;
    let base = http_base(relay);
    for p in &gone {
        let ts = now_ms();
        let sig = identity.sign(&auth::revoke_text(&identity.device, &p.key, ts));
        let sent = client()
            .post(format!("{base}/v1/revoke"))
            .json(&json!({ "device": identity.device, "pub": identity.public, "key": p.key, "ts": ts, "sig": sig }))
            .send()
            .await;
        match sent {
            Ok(r) if r.status().is_success() => {}
            Ok(r) => eprintln!("The relay did not confirm ({}); this device refuses the page anyway.", failure(r).await),
            Err(e) => eprintln!("Cannot reach the relay ({e}); this device refuses the page anyway."),
        }
    }
    Ok(())
}
