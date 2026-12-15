//! `webacp pair`, `webacp apps`, `webacp revoke` (`docs/DESIGN.md` §3.2,
//! §3.4, §4).

use std::io::{BufRead as _, Write as _};

use anyhow::{Context as _, bail};
use serde::Deserialize;
use serde_json::json;
use webacp_proto::auth::{self, check, code};

use crate::device::account::clean_label;
use crate::device::home::{Home, Pairing, http_base, now_ms};

#[derive(Default, Deserialize)]
struct Info {
    /// None: a program (an app's server), not a web page.
    origin: Option<String>,
    #[serde(default)]
    name: String,
    /// The page's key and its commitment to a nonce (the pairing check,
    /// `docs/PROTOCOL.md` §2.2); none from a page or relay of 0.10.4 or
    /// earlier.
    #[serde(default)]
    key: Option<String>,
    #[serde(default)]
    commit: Option<String>,
    /// The page's nonce, once it revealed it.
    #[serde(default)]
    nonce: Option<String>,
}

/// How often the device looks whether the page revealed its nonce.
const REVEAL_POLL: std::time::Duration =
    std::time::Duration::from_millis(if cfg!(test) { 20 } else { 1000 });
/// How long it waits for that, at most (a pairing code lives ten minutes).
const REVEAL_WAIT: std::time::Duration =
    std::time::Duration::from_secs(if cfg!(test) { 1 } else { 600 });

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
/// link`). Anyone who saw that code could have used it, so, as with a code,
/// Enter alone does not pair.
pub async fn pair(
    home: &Home,
    relay: &str,
    typed: &str,
    yes: bool,
    invited: bool,
) -> anyhow::Result<bool> {
    pair_asking(home, relay, typed, invited, |question, default| {
        yes || confirm(question, default)
    })
    .await
}

/// [`pair`], with `ask` putting the question (tests answer it).
async fn pair_asking(
    home: &Home,
    relay: &str,
    typed: &str,
    invited: bool,
    ask: impl FnOnce(&str, bool) -> bool,
) -> anyhow::Result<bool> {
    let code = code::normalize(typed).with_context(|| {
        format!("{typed:?} is not a pairing code (8 letters and digits, like K7QM-2XPD)")
    })?;
    let base = http_base(relay);
    let identity = home.identity()?;
    let http = client();

    let info = pairing_info(&http, &base, &code)
        .await
        .with_context(|| format!("cannot reach the relay at {base}"))??;
    // What is kept is what the person saw: an origin that cannot be shown
    // as it is (control characters, text that reads in another order) is
    // no browser's anyway.
    if let Some(origin) = &info.origin
        && clean_label(origin) != *origin
    {
        bail!(
            "the pairing names a website that is not a web address ({:?}); not pairing",
            clean_label(origin)
        );
    }
    let name = clean_label(&info.name);
    let reject = |reason: Option<&'static str>| {
        let http = &http;
        let (base, code) = (&base, &code);
        async move {
            let _ = http
                .post(format!("{base}/v1/pair/reject"))
                .json(&json!({ "code": code, "reason": reason }))
                .send()
                .await;
        }
    };
    // The page's key and commitment, fixed before this device says
    // anything: the check code depends on a nonce the page chose before it
    // saw this device's (§2.2).
    let (Some(key), Some(commit)) = (
        info.key.clone().filter(|k| auth::valid_key(k)),
        info.commit.clone().filter(|c| check::valid_nonce(c)),
    ) else {
        reject(Some("page_outdated")).await;
        bail!(
            "this page pairs with the old check code, which the relay could fake: this webacp no longer pairs with it.\n  Ask whoever runs {} to update its pairing (webacp PROTOCOL §2.2), or update the relay at {base} if it is your own.",
            label(&info.origin, &name)
        );
    };

    let p = crate::ui::Paint::err();
    let what = if info.origin.is_some() {
        "website"
    } else {
        "program"
    };
    let this_computer = format!(
        "({}, device {})",
        crate::device::hostname(),
        identity.device
    );
    let managers = crate::admin::manage::managers(home.config()?.manage_origins);
    for line in shown(&info, invited, &managers, p, &this_computer) {
        eprintln!("{line}");
    }

    // This device's nonce, in the clear, with its key; then the page's,
    // which must open the commitment read above.
    let mut nonce = [0u8; check::NONCE_BYTES];
    getrandom::fill(&mut nonce).map_err(|e| anyhow::anyhow!("no randomness: {e}"))?;
    let device_nonce = auth::b64(&nonce);
    let ts = now_ms();
    let sig = identity.sign(&check::nonce_text(
        &code,
        &identity.device,
        &device_nonce,
        ts,
    ));
    let response = http
        .post(format!("{base}/v1/pair/nonce"))
        .json(&json!({ "code": code, "device": identity.device, "pub": identity.public, "name": crate::device::hostname(), "nonce": device_nonce, "ts": ts, "sig": sig }))
        .send()
        .await?;
    if !response.status().is_success() {
        bail!("{}", failure(response).await);
    }
    eprintln!(
        "  {}",
        p.dim(&format!("Waiting for the {what} to show its check code…"))
    );
    let page_nonce = revealed(&http, &base, &code).await?;
    if !check::opens(&commit, &key, &page_nonce) {
        reject(None).await;
        bail!(
            "the {what}'s check does not match what it committed to: something between it and this computer changed it. Not paired."
        );
    }
    let check_code = check::code(
        info.origin.as_deref(),
        &key,
        &identity.public,
        &page_nonce,
        &device_nonce,
    );
    eprintln!();
    eprintln!("  Check code  {}", p.bold(&p.green(&check_code)));
    eprintln!(
        "  {}",
        p.dim(&format!(
            "The {what} shows six digits too. Pair only if they are the same: if they differ, someone in between is pretending to be one side."
        ))
    );
    eprintln!();
    if !ask(
        &format!("  Does the {what} show {check_code}? Pair with it?"),
        false,
    ) {
        reject(None).await;
        eprintln!("Not paired.");
        return Ok(false);
    }

    let ts = now_ms();
    let sig = identity.sign(&auth::approve_text(&code, &identity.device, ts));
    let response = http
        .post(format!("{base}/v1/pair/approve"))
        .json(&json!({ "code": code, "device": identity.device, "pub": identity.public, "name": crate::device::hostname(), "ts": ts, "sig": sig }))
        .send()
        .await?;
    if !response.status().is_success() {
        bail!("{}", failure(response).await);
    }
    let approved: Approved = response.json().await?;
    // The person said yes to what was shown, not to whatever the relay
    // approved: if that differs, the relay forgets it and nothing is kept.
    if approved.key != key || approved.origin != info.origin || approved.name != info.name {
        let ts = now_ms();
        let sig = identity.sign(&auth::revoke_text(&identity.device, &approved.key, ts));
        let _ = http
            .post(format!("{base}/v1/revoke"))
            .json(&json!({ "device": identity.device, "pub": identity.public, "key": approved.key, "ts": ts, "sig": sig }))
            .send()
            .await;
        bail!(
            "the relay approved another {what} ({}) than the one shown; nothing was kept",
            label(&approved.origin, &approved.name)
        );
    }

    home.edit_pairings(|pairings| {
        pairings.retain(|p| p.key != approved.key);
        pairings.push(Pairing {
            key: approved.key,
            origin: info.origin.clone(),
            name: name.clone(),
            created: approved.created,
            encrypted: false,
        });
        ((), true)
    })?;
    let mut config = home.config()?;
    if config.relay.as_deref() != Some(relay) {
        config.relay = Some(relay.to_string());
        home.save_config(&config)?;
    }
    eprintln!();
    eprintln!(
        "  {} Paired with {}",
        p.green("✓"),
        p.bold(&label(&info.origin, &name))
    );
    eprintln!();
    Ok(true)
}

/// `GET /v1/pair/info`: the pairing as the relay has it (outer error: the
/// relay cannot be reached).
async fn pairing_info(
    http: &reqwest::Client,
    base: &str,
    code: &str,
) -> reqwest::Result<anyhow::Result<Info>> {
    let response = http
        .get(format!("{base}/v1/pair/info"))
        .query(&[("code", code)])
        .send()
        .await?;
    if !response.status().is_success() {
        return Ok(Err(failure(response).await));
    }
    Ok(response.json::<Info>().await.map_err(Into::into))
}

/// The page's nonce, once it revealed it (it does as soon as it sees this
/// device's).
async fn revealed(http: &reqwest::Client, base: &str, code: &str) -> anyhow::Result<String> {
    let deadline = std::time::Instant::now() + REVEAL_WAIT;
    loop {
        match pairing_info(http, base, code).await {
            Ok(Ok(info)) => {
                if let Some(nonce) = info.nonce {
                    return Ok(nonce);
                }
            }
            Ok(Err(gone)) => {
                bail!("the pairing ended before the page showed its check code ({gone})")
            }
            Err(_) => {} // the network: try again
        }
        if std::time::Instant::now() > deadline {
            bail!("the page did not show its check code in time; nothing was paired");
        }
        tokio::time::sleep(REVEAL_POLL).await;
    }
}

/// What the terminal shows before asking whether to pair. The origin and
/// name are whatever the requester sent: shown without control characters
/// or bidirectional overrides, and the origin as claimed (a browser cannot
/// lie about it, anything else that asks for a code can). `managers`: the
/// origins allowed to manage this computer.
fn shown(
    info: &Info,
    invited: bool,
    managers: &[String],
    p: crate::ui::Paint,
    this_computer: &str,
) -> Vec<String> {
    let mut lines = vec![String::new()];
    let name = clean_label(&info.name);
    let what = if info.origin.is_some() {
        "website"
    } else {
        "program"
    };
    match &info.origin {
        Some(origin) => {
            let name = if name.is_empty() {
                String::new()
            } else {
                p.dim(&format!("  {name}"))
            };
            lines.push(format!("  {}{name}", p.bold(&clean_label(origin))));
            lines.push(format!(
                "  {}",
                p.dim("(as claimed by the page; programs can claim any origin)")
            ));
        }
        None => {
            lines.push(format!(
                "  {} calling itself {}",
                p.yellow("A program, not a web page,"),
                p.bold(&format!("{name:?}"))
            ));
            lines.push(format!(
                "  {}",
                p.dim("(an app's server; nothing proves the name: pair only if you started this)")
            ));
        }
    }
    lines.push(format!(
        "  wants to use the agents on this computer {}",
        p.dim(this_computer)
    ));
    lines.push(String::new());
    lines.push("  It can start agent sessions in the folders you share and talk to them.".into());
    lines.push("  Sessions start in a mode where the agents ask before commands and file".into());
    lines.push(format!(
        "  changes, and the {what} shows you those questions. It can also switch an"
    ));
    lines.push("  agent to a mode that does not ask. Rules you set in your agents to allow".into());
    lines.push("  things automatically apply to it too.".into());
    if info.origin.as_ref().is_some_and(|o| managers.contains(o)) {
        lines.push(format!(
            "  {}",
            p.yellow("Approving also lets it manage this computer: install agents, sign them")
        ));
        lines.push(format!(
            "  {}",
            p.yellow("in, set their keys and open terminals.")
        ));
    }
    lines.push(String::new());
    if invited {
        lines.push("  It came through the QR code or link of `webacp link`: anyone who saw".into());
        lines.push(
            "  that code could have used it. Pair only if you just opened it yourself.".into(),
        );
        lines.push(String::new());
    }
    lines
}

/// How a pairing is shown: its origin, or `program "name"` (never with
/// terminal escapes).
pub fn label(origin: &Option<String>, name: &str) -> String {
    match origin {
        Some(origin) => clean_label(origin),
        None => format!("program {:?}", clean_label(name)),
    }
}

/// `webacp link`: show a QR code (and link) that opens the web app on
/// another device and pairs it with this one; wait for it, then pair as
/// `webacp pair` does. Returns whether it was paired.
pub async fn link(home: &Home, relay: &str, app: Option<&str>, yes: bool) -> anyhow::Result<bool> {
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
    let id = invite["id"]
        .as_str()
        .context("the relay sent no invitation")?
        .to_string();

    let relay_part = if relay != crate::config::DEFAULT_RELAY {
        format!("&relay={}", query_escape(relay))
    } else {
        String::new()
    };
    // What the QR code says: an invitation any app can scan, or a link.
    let invitation = format!("webacp:join?invite={id}{relay_part}");
    let link = format!(
        "{}#join={id}{relay_part}",
        app.unwrap_or("https://webacp.dev/demo")
            .trim_end_matches('/')
    );
    let p = crate::ui::Paint::err();
    eprintln!();
    eprintln!(
        "{}",
        qr(if app.is_some() { &link } else { &invitation }, p.enabled())
    );
    eprintln!();
    if app.is_some() {
        eprintln!(
            "  {}",
            p.bold("Scan it with the phone or tablet you want to use, or open the link there:")
        );
    } else {
        eprintln!("  {}", p.bold("Scan it in the web app you want to use"));
        eprintln!("  {}", p.dim("(in webacp.dev/demo: Add a computer → Scan QR code), or open this link on that device:"));
    }
    eprintln!();
    eprintln!("  {}", p.cyan(&link));
    eprintln!();
    eprintln!(
        "  {}",
        p.dim("Waiting for it (10 minutes)… Ctrl-C to stop.")
    );

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(600);
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        if std::time::Instant::now() > deadline {
            bail!("nobody opened the link in 10 minutes; run `webacp link` again");
        }
        let response = http
            .get(format!("{base}/v1/invite/status"))
            .query(&[("id", id.as_str())])
            .send()
            .await;
        let Ok(response) = response else { continue };
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            bail!("the invitation expired; run `webacp link` again");
        }
        let Ok(status) = response.json::<serde_json::Value>().await else {
            continue;
        };
        if let Some(code) = status["code"].as_str() {
            return pair(home, relay, code, yes, true).await;
        }
    }
}

/// `text` as a QR code for a terminal, two modules per character. With
/// colors, explicitly black on white with a quiet zone, so it scans on dark
/// and light terminals alike (a code drawn in the terminal's own colors
/// comes out inverted on one of them).
fn qr(text: &str, color: bool) -> String {
    let Ok(code) = qrcode::QrCode::new(text.as_bytes()) else {
        return String::from("  (the invitation is too long for a QR code)");
    };
    let width = code.width();
    let dark: Vec<bool> = code
        .to_colors()
        .into_iter()
        .map(|c| c == qrcode::Color::Dark)
        .collect();
    const QUIET: usize = 2;
    let size = width + 2 * QUIET;
    let at = |x: usize, y: usize| -> bool {
        x >= QUIET
            && y >= QUIET
            && x < QUIET + width
            && y < QUIET + width
            && dark[(y - QUIET) * width + (x - QUIET)]
    };
    let mut out = Vec::new();
    for y in (0..size).step_by(2) {
        let mut line = String::from("  ");
        let mut last = None;
        for x in 0..size {
            let (top, bottom) = (at(x, y), y + 1 < size && at(x, y + 1));
            if color {
                // ▀: the top module in the foreground, the bottom one behind
                // (black 16, white 231); a new code only when they change.
                let pair = (if top { 16 } else { 231 }, if bottom { 16 } else { 231 });
                if last != Some(pair) {
                    line.push_str(&format!("\x1b[38;5;{};48;5;{}m", pair.0, pair.1));
                    last = Some(pair);
                }
                line.push('▀');
            } else {
                // No colors: dark modules as ink, for paper-like backgrounds.
                line.push(match (top, bottom) {
                    (true, true) => '█',
                    (true, false) => '▀',
                    (false, true) => '▄',
                    (false, false) => ' ',
                });
            }
        }
        if color {
            line.push_str("\x1b[0m");
        }
        out.push(line);
    }
    out.join("\n")
}

/// `text` safe in a URL query value.
fn query_escape(text: &str) -> String {
    text.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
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
    let apps = crate::workspace::apps_dir(home).ok();
    for p in &pairings {
        let name = if p.name.is_empty() || p.origin.is_none() {
            String::new()
        } else {
            clean_label(&p.name)
        };
        println!(
            "  {} {:<34} {:<16} {}",
            paint.green("●"),
            label(&p.origin, &p.name),
            paint.dim(&name),
            paint.dim(&format!(
                "since {} · key {}…",
                crate::ui::date(p.created),
                &p.key[..8.min(p.key.len())]
            ))
        );
        if let Some(dir) = app_folder(apps.as_deref(), p) {
            println!(
                "    {}",
                paint.dim(&format!(
                    "{}  {}",
                    crate::ui::tilde(&dir),
                    crate::workspace::human_size(crate::workspace::size(&dir))
                ))
            );
            // What it has this computer do when no page is open.
            let tasks = crate::workspace::tasks::scheduled(&dir);
            if !tasks.is_empty() {
                println!(
                    "    {}",
                    paint.dim(&format!("scheduled tasks: {}", tasks.join(", ")))
                );
            }
        }
    }
    println!();
    println!("  {}", paint.dim("Unpair one with `webacp revoke <origin>`; move an app's folder with `webacp export <origin>`."));
    println!();
    Ok(())
}

/// The app folder of a pairing, if it has one.
fn app_folder(
    apps: Option<&std::path::Path>,
    p: &crate::device::home::Pairing,
) -> Option<std::path::PathBuf> {
    let dir = apps?.join(crate::workspace::dir_name(p.origin.as_deref(), &p.name)?);
    dir.join(".webacp").is_dir().then_some(dir)
}

/// The relay, for program keys (`account::Registry`, `docs/PROTOCOL.md`
/// §2.10): the device registers a key the owner made for a program as a
/// program pairing of its own, through the endpoints a program pairing uses,
/// and removes it with the device-signed revocation. The relay sees a
/// program pairing; only the device knows whose key it is and for which
/// origin.
pub struct Registry<'a> {
    pub relay: &'a str,
    pub identity: &'a crate::device::home::Identity,
    /// This computer's name, as `webacp pair` gives it.
    pub device_name: &'a str,
}

impl crate::device::account::Registry for Registry<'_> {
    async fn register(&self, key: &str, name: &str) -> anyhow::Result<()> {
        let base = http_base(self.relay);
        let http = client();
        // As a program asks: no `Origin`, with a name.
        let response = http
            .post(format!("{base}/v1/pair"))
            .json(&json!({ "key": key, "name": name }))
            .send()
            .await
            .with_context(|| format!("cannot reach the relay at {base}"))?;
        if !response.status().is_success() {
            bail!("{}", failure(response).await);
        }
        let created: serde_json::Value = response.json().await?;
        let code = created["code"]
            .as_str()
            .and_then(code::normalize)
            .context("the relay sent no pairing code")?;
        let identity = self.identity;
        let ts = now_ms();
        let sig = identity.sign(&auth::approve_text(&code, &identity.device, ts));
        let response = http
            .post(format!("{base}/v1/pair/approve"))
            .json(&json!({ "code": code, "device": identity.device, "pub": identity.public, "name": self.device_name, "ts": ts, "sig": sig }))
            .send()
            .await?;
        if !response.status().is_success() {
            bail!("{}", failure(response).await);
        }
        let approved: Approved = response.json().await?;
        if approved.key != key || approved.origin.is_some() {
            bail!("the relay approved another key than the one asked for");
        }
        Ok(())
    }

    async fn unregister(&self, key: &str) -> anyhow::Result<()> {
        let identity = self.identity;
        let ts = now_ms();
        let sig = identity.sign(&auth::revoke_text(&identity.device, key, ts));
        let response = client()
            .post(format!("{}/v1/revoke", http_base(self.relay)))
            .json(&json!({ "device": identity.device, "pub": identity.public, "key": key, "ts": ts, "sig": sig }))
            .send()
            .await
            .context("cannot reach the relay")?;
        if !response.status().is_success() {
            bail!("{}", failure(response).await);
        }
        Ok(())
    }
}

/// Remove the pairings matching `which` (an origin, a program's name, or
/// the start of a key) here and at the relay, which disconnects their pages
/// at once.
pub async fn revoke(home: &Home, relay: Option<&str>, which: &str) -> anyhow::Result<()> {
    let gone = home.edit_pairings(|pairings| {
        let (gone, kept): (Vec<_>, Vec<_>) = pairings.drain(..).partition(|p| {
            p.origin.as_deref() == Some(which)
                || (p.origin.is_none() && p.name == which)
                || (which.len() >= 6 && p.key.starts_with(which))
        });
        *pairings = kept;
        let changed = !gone.is_empty();
        (gone, changed)
    })?;
    if gone.is_empty() {
        bail!("no pairing matches {which:?} (see `webacp apps`)");
    }
    let apps = crate::workspace::apps_dir(home).ok();
    for p in &gone {
        eprintln!(
            "Revoked {} (key {}…).",
            label(&p.origin, &p.name),
            &p.key[..8.min(p.key.len())]
        );
        if let Some(dir) = app_folder(apps.as_deref(), p) {
            eprintln!(
                "Its folder stays in {}, for when it pairs again; delete it yourself if you do not need it.",
                crate::ui::tilde(&dir)
            );
        }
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
            Ok(r) => eprintln!(
                "The relay did not confirm ({}); this device refuses the page anyway.",
                failure(r).await
            ),
            Err(e) => {
                eprintln!("Cannot reach the relay ({e}); this device refuses the page anyway.")
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::sync::{Arc, Mutex};

    const CODE: &str = "K7QM-2XPD";

    fn key() -> String {
        "A".repeat(43)
    }

    fn temp_home(name: &str) -> Home {
        let dir =
            std::env::temp_dir().join(format!("webacp-pairing-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Home::at(dir)
    }

    fn page_nonce() -> String {
        auth::b64(&[5u8; 32])
    }

    /// What the fake relay saw: the requests in order, and the device's
    /// answer to the check.
    #[derive(Default)]
    struct Seen {
        asked: Vec<&'static str>,
        answer: Option<Value>,
    }

    /// A relay that shows `info` for any code, plays a page that committed
    /// to [`page_nonce`] (and reveals `reveal` once the device answered),
    /// and answers an approval with `approved`; it notes what it was asked.
    async fn fake_relay_revealing(
        info: Value,
        reveal: Option<String>,
        approved: Value,
    ) -> (String, Arc<Mutex<Seen>>) {
        use axum::routing::{get, post};
        let seen = Arc::new(Mutex::new(Seen::default()));
        let mut info = info;
        if info.get("key").is_none() {
            info["key"] = json!(key());
            info["commit"] = json!(check::commitment(&key(), &page_nonce()));
        }
        let answer = |what: &'static str, body: Value| {
            let seen = seen.clone();
            move || {
                seen.lock().unwrap().asked.push(what);
                let body = body.clone();
                async move { axum::Json(body) }
            }
        };
        let shown = {
            let seen = seen.clone();
            move || {
                let mut seen = seen.lock().unwrap();
                seen.asked.push("info");
                let mut info = info.clone();
                // The page reveals only after the device answered.
                if seen.answer.is_some() {
                    info["nonce"] = json!(reveal);
                }
                async move { axum::Json(info) }
            }
        };
        let answered = {
            let seen = seen.clone();
            move |axum::Json(body): axum::Json<Value>| {
                let mut seen = seen.lock().unwrap();
                seen.asked.push("nonce");
                seen.answer = Some(body);
                async move { axum::Json(json!({ "ok": true })) }
            }
        };
        let app = axum::Router::new()
            .route("/v1/pair/info", get(shown))
            .route("/v1/pair/nonce", post(answered))
            .route("/v1/pair/approve", post(answer("approve", approved)))
            .route("/v1/pair/reject", post(answer("reject", json!({}))))
            .route(
                "/v1/revoke",
                post(answer("revoke", json!({ "revoked": true }))),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = format!("ws://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await });
        (relay, seen)
    }

    /// [`fake_relay_revealing`] with an honest page.
    async fn fake_relay(info: Value, approved: Value) -> (String, Arc<Mutex<Seen>>) {
        fake_relay_revealing(info, Some(page_nonce()), approved).await
    }

    fn asked(seen: &Arc<Mutex<Seen>>) -> Vec<&'static str> {
        seen.lock().unwrap().asked.clone()
    }

    fn good_info() -> Value {
        json!({ "origin": "https://good.example", "name": "Good", "kind": "web" })
    }

    fn approved(origin: Option<&str>, name: &str) -> Value {
        json!({ "key": key(), "origin": origin, "name": name, "created": 1 })
    }

    #[tokio::test]
    async fn the_pairing_kept_is_the_one_shown() {
        let yes = |_: &str, _: bool| true;
        // The relay's approval names another website than the one shown,
        // or a website where a program was shown, or another key: nothing
        // is kept.
        let mut other_key = approved(Some("https://good.example"), "Good");
        other_key["key"] = json!("B".repeat(43));
        for (info, answer) in [
            (good_info(), approved(Some("https://evil.example"), "Good")),
            (good_info(), approved(Some("https://good.example"), "Other")),
            (good_info(), approved(None, "Good")),
            (good_info(), other_key),
            (
                json!({ "origin": null, "name": "bot", "kind": "program" }),
                approved(Some("https://evil.example"), "bot"),
            ),
        ] {
            let (relay, seen) = fake_relay(info, answer.clone()).await;
            let home = temp_home("swapped");
            let paired = pair_asking(&home, &relay, CODE, false, yes).await;
            assert!(paired.is_err(), "kept {answer}: {paired:?}");
            assert!(home.pairings().unwrap().is_empty(), "kept {answer}");
            // And the relay is told to forget what it approved.
            assert!(asked(&seen).contains(&"revoke"));
        }
        // An origin that cannot be shown as it is: refused before asking.
        let hostile = json!({ "origin": "https://a.example\u{202e}", "name": "A", "kind": "web" });
        let (relay, seen) = fake_relay(hostile, approved(Some("https://a.example"), "A")).await;
        let never = |_: &str, _: bool| panic!("asked about an origin it could not show");
        let home = temp_home("unshowable");
        assert!(
            pair_asking(&home, &relay, CODE, false, never)
                .await
                .is_err()
        );
        assert!(!asked(&seen).contains(&"approve"));
        // An honest relay: kept as shown.
        let (relay, _) =
            fake_relay(good_info(), approved(Some("https://good.example"), "Good")).await;
        let home = temp_home("honest");
        assert!(pair_asking(&home, &relay, CODE, false, yes).await.unwrap());
        let kept = home.pairings().unwrap();
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].origin.as_deref(), Some("https://good.example"));
        assert_eq!(kept[0].name, "Good");
        assert_eq!(kept[0].key, key());
    }

    /// The person is asked with the code the page computes: over the
    /// origin, both keys and both nonces, the device's sent (signed) before
    /// the page's was revealed.
    #[tokio::test]
    async fn the_question_shows_the_code_the_page_computes() {
        let (relay, seen) =
            fake_relay(good_info(), approved(Some("https://good.example"), "Good")).await;
        let home = temp_home("code");
        let question = Arc::new(Mutex::new(String::new()));
        let asked_with = question.clone();
        let ask = move |q: &str, _: bool| {
            *asked_with.lock().unwrap() = q.to_string();
            true
        };
        assert!(pair_asking(&home, &relay, CODE, false, ask).await.unwrap());
        let order = asked(&seen);
        let at = |what| order.iter().position(|a| *a == what).unwrap();
        assert!(at("nonce") < at("approve"), "{order:?}");
        let answer = seen.lock().unwrap().answer.clone().unwrap();
        let identity = home.identity().unwrap();
        assert_eq!(answer["pub"], identity.public);
        assert_eq!(answer["device"], identity.device);
        let device_nonce = answer["nonce"].as_str().unwrap();
        assert!(check::valid_nonce(device_nonce));
        let code = code::normalize(CODE).unwrap();
        assert!(auth::verify_device(
            &identity.device,
            &identity.public,
            &check::nonce_text(
                &code,
                &identity.device,
                device_nonce,
                answer["ts"].as_u64().unwrap()
            ),
            answer["sig"].as_str().unwrap(),
        ));
        // The page's side: it knows its nonce, its key, its origin, and the
        // device's key and nonce from its status.
        let page = check::code(
            Some("https://good.example"),
            &key(),
            &identity.public,
            &page_nonce(),
            device_nonce,
        );
        let question = question.lock().unwrap().clone();
        assert!(question.contains(&page), "{question:?} lacks {page}");
    }

    /// A relay that reveals a nonce the page did not commit to (it played
    /// the page with a key of its own and now wants a code of its choosing),
    /// or a page that never reveals: not paired, never asked.
    #[tokio::test]
    async fn a_nonce_that_does_not_open_the_commitment_is_refused() {
        let never = |_: &str, _: bool| panic!("asked although the check failed");
        for reveal in [Some(auth::b64(&[6u8; 32])), Some("short".into()), None] {
            let (relay, seen) = fake_relay_revealing(
                good_info(),
                reveal.clone(),
                approved(Some("https://good.example"), "Good"),
            )
            .await;
            let home = temp_home("mitm");
            let paired = pair_asking(&home, &relay, CODE, false, never).await;
            assert!(paired.is_err(), "{reveal:?}");
            assert!(!asked(&seen).contains(&"approve"), "{reveal:?}");
            assert!(home.pairings().unwrap().is_empty());
        }
    }

    /// A page (or relay) of 0.10.4 or earlier sends no commitment: refused
    /// with that reason, before this device says anything.
    #[tokio::test]
    async fn a_page_without_the_check_is_refused_with_a_reason() {
        let old =
            json!({ "origin": "https://old.example", "name": "Old", "kind": "web", "key": key() });
        let (relay, seen) = fake_relay(old, approved(Some("https://old.example"), "Old")).await;
        let home = temp_home("old-page");
        let never = |_: &str, _: bool| panic!("asked about an old page");
        let error = pair_asking(&home, &relay, CODE, false, never)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("old check code"), "{error}");
        let order = asked(&seen);
        assert!(
            order.contains(&"reject") && !order.contains(&"nonce"),
            "{order:?}"
        );
    }

    #[tokio::test]
    async fn pressing_enter_alone_does_not_pair() {
        let enter = |_: &str, default: bool| default;
        for invited in [true, false] {
            let (relay, seen) =
                fake_relay(good_info(), approved(Some("https://good.example"), "Good")).await;
            let home = temp_home("enter");
            assert!(
                !pair_asking(&home, &relay, CODE, invited, enter)
                    .await
                    .unwrap()
            );
            assert!(home.pairings().unwrap().is_empty());
            let asked = asked(&seen);
            assert!(asked.contains(&"reject") && !asked.contains(&"approve"));
        }
    }

    #[test]
    fn what_the_terminal_shows_is_claimed_and_clean() {
        let plain = crate::ui::Paint::plain();
        let managers = vec!["https://webacp.dev".to_string()];
        let text = |info: &Info, invited: bool| {
            shown(info, invited, &managers, plain, "(here)").join("\n")
        };
        let hostile = Info {
            origin: Some("https://a.example\u{1b}[2J\u{202e}lmth.exe".into()),
            name: "App\u{1b}]0;title\u{7}\u{202e}".into(),
            ..Info::default()
        };
        let program = Info {
            origin: None,
            name: "bot\u{1b}[31m\u{202e}".into(),
            ..Info::default()
        };
        for (info, invited) in [(&hostile, true), (&hostile, false), (&program, false)] {
            let text = text(info, invited);
            assert!(
                !text.contains(['\u{1b}', '\u{7}', '\u{202e}']),
                "escapes reach the terminal: {text:?}"
            );
        }
        // Any origin is as the page claims it; a manager's says what else
        // approving lets it do.
        let console = Info {
            origin: Some("https://webacp.dev".into()),
            name: "Console".into(),
            ..Info::default()
        };
        for invited in [true, false] {
            let other = text(&hostile, invited);
            assert!(other.contains("as claimed by the page"), "{other}");
            assert!(!other.contains("manage this computer"), "{other}");
            let manager = text(&console, invited);
            assert!(manager.contains("as claimed by the page"), "{manager}");
            assert!(manager.contains("manage this computer"), "{manager}");
        }
    }
}
