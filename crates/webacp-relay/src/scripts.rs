//! `GET /install.sh` and `GET /install.ps1`: the installers in `scripts/`,
//! with the download repository, this relay's address and (from `?pair=`)
//! the pairing code filled in, so one pasted line installs and pairs.

use webacp_proto::auth::code;
use worker::*;

use crate::query;

const SH: &str = include_str!("../../../scripts/install.sh");
const PS1: &str = include_str!("../../../scripts/install.ps1");

pub fn serve(url: &Url, env: &Env) -> Result<Response> {
    let (template, content_type) = if url.path() == "/install.sh" {
        (SH, "text/x-shellscript; charset=utf-8")
    } else {
        (PS1, "text/plain; charset=utf-8")
    };
    // `owner/name`; anything else is left out rather than put in a script.
    let repo = env
        .var("GITHUB_REPO")
        .map(|v| v.to_string())
        .ok()
        .filter(|r| valid_repo(r))
        .unwrap_or_default();
    let scheme = if url.scheme() == "https" { "wss" } else { "ws" };
    let host = match (url.host_str().filter(|h| valid_host(h)), url.port()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_string(),
        (None, _) => String::new(),
    };
    let relay = if host.is_empty() {
        String::new()
    } else {
        format!("{scheme}://{host}")
    };
    let pair = query(url, "pair")
        .and_then(|c| code::normalize(&c))
        .map(|c| code::display(&c))
        .unwrap_or_default();
    let body = template
        .replace("__WEBACP_REPO__", &repo)
        .replace("__WEBACP_RELAY__", &relay)
        .replace("__WEBACP_PAIR__", &pair);
    let mut response = Response::ok(body)?;
    response.headers_mut().set("Content-Type", content_type)?;
    response.headers_mut().set("Cache-Control", "no-store")?;
    response
        .headers_mut()
        .set("X-Content-Type-Options", "nosniff")?;
    Ok(response)
}

fn valid_host(host: &str) -> bool {
    if host.is_empty() || host.len() > 253 {
        return false;
    }
    if let Some(v6) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        return !v6.is_empty() && v6.bytes().all(|b| b.is_ascii_hexdigit() || b == b':');
    }
    host.bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.'))
}

fn valid_repo(repo: &str) -> bool {
    let ok = |part: &str| {
        !part.is_empty()
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    };
    matches!(repo.split_once('/'), Some((owner, name)) if ok(owner) && ok(name))
}
