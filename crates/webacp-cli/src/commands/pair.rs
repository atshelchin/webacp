//! `webacp pair` and `webacp link`, and what follows a pairing: sharing
//! this computer now and from every login on.

use crate::admin::service;
use crate::device::home::Home;
use crate::device::{pairing, status};
use crate::ui;

use super::relay_or_config;
use super::up::up;

/// `webacp pair <code>`.
pub async fn pair(
    home: Home,
    code: String,
    relay: Option<String>,
    yes: bool,
) -> anyhow::Result<()> {
    let relay = relay_or_config(relay, &home)?;
    if !pairing::pair(&home, &relay, &code, yes, false).await? {
        return Ok(());
    }
    if home.owner()?.is_none() {
        let p = ui::Paint::err();
        eprintln!(
            "  {}",
            p.dim("No account required. Run `webacp login` later only if you want wallet sync across browsers.")
        );
    }
    if already_sharing(&home, &relay) || yes {
        return Ok(());
    }
    after_pairing(home, relay).await
}

/// `webacp link`.
pub async fn link(
    home: Home,
    relay: Option<String>,
    app: Option<String>,
    yes: bool,
) -> anyhow::Result<()> {
    let relay = relay_or_config(relay, &home)?;
    if !pairing::link(&home, &relay, app.as_deref(), yes).await? || yes {
        return Ok(());
    }
    if already_sharing(&home, &relay) {
        return Ok(());
    }
    after_pairing(home, relay).await
}

/// After a pairing, when this computer is already sharing (the service, or
/// `up` elsewhere): the new app can use it at once, nothing to set up. If
/// the app is on another relay, the running copy moves there.
fn already_sharing(home: &Home, relay: &str) -> bool {
    let Some(state) = status::read(home) else {
        return false;
    };
    let p = ui::Paint::err();
    let current = state["relay"].as_str().unwrap_or_default();
    if current == relay {
        eprintln!(
            "  {}",
            p.dim("This computer is already sharing: the app can use it now.")
        );
        return true;
    }
    eprintln!();
    eprintln!(
        "  {} This computer was sharing through {current}; it now uses {relay}.",
        p.yellow("!")
    );
    eprintln!(
        "    {}",
        p.dim(&format!(
            "Apps paired through {current} need to pair again (a computer uses one relay)."
        ))
    );
    if service::runs_this() {
        match service::install(home) {
            Ok(_) => eprintln!(
                "  {} Restarted the background service on the new relay.",
                p.green("✓")
            ),
            Err(error) => eprintln!(
                "  Could not restart the service ({error:#}): run `webacp service install`."
            ),
        }
    } else {
        eprintln!("    Restart `webacp up` to use the new relay.");
    }
    true
}

/// After a pairing: offer to share now and from every login on (a
/// background service), else here in the foreground.
async fn after_pairing(home: Home, relay: String) -> anyhow::Result<()> {
    let mut config = home.config()?;
    let roots = if config.roots.is_empty() {
        vec![std::env::current_dir()?]
    } else {
        config.roots.clone()
    };
    let shown = roots
        .iter()
        .map(|r| r.display().to_string())
        .collect::<Vec<_>>()
        .join(", ");
    if !pairing::confirm(
        &format!("Share your agents in {shown}, now and whenever you log in?"),
        true,
    ) {
        eprintln!("Run `webacp up` in the folder you want to share when you are ready.");
        return Ok(());
    }
    if config.roots.is_empty() {
        config.roots = roots.clone();
        home.save_config(&config)?;
    }
    match service::install(&home) {
        Ok(done) => {
            eprintln!("Sharing in the background: {done}.");
            eprintln!(
                "`webacp status` shows what it is doing; `webacp service uninstall` stops it."
            );
            Ok(())
        }
        Err(error) => {
            eprintln!(
                "Could not start a background service ({error:#}); sharing here until you press Ctrl-C."
            );
            // In place of the service: it gets speech as the service would.
            up(home, relay, roots, true).await
        }
    }
}
