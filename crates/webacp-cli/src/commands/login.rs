//! `webacp login` and `webacp logout`: the wallet this computer belongs to.

use crate::admin::service;
use crate::device::home::Home;
use crate::device::{account, hostname, pairing, status};
use crate::ui;

/// `webacp login`: sign in with the wallet, tell the relay.
pub async fn login(home: &Home, relay: &str) -> anyhow::Result<()> {
    let p = ui::Paint::err();
    let sub3 = account::Sub3::from_config(&home.config()?.account);
    let before = home.owner()?.map(|o| o.owner);
    let programs: Vec<String> = home
        .grants()
        .unwrap_or_default()
        .into_iter()
        .filter(|g| g.kind == account::Kind::Program)
        .map(|g| g.key)
        .collect();
    let (mut owner, token) = account::login(home, &sub3).await?;
    // A new owner: what the old one allowed went (`account::login`), and
    // the old owner's program keys go from the relay too.
    if before.is_some_and(|b| b != owner.owner) {
        unregister_programs(home, relay, &programs).await;
    }
    let shown = account::checksum(&owner.owner).unwrap_or_else(|| owner.owner.clone());
    eprintln!(
        "  {} This computer now belongs to {}",
        p.green("✓"),
        p.bold(&shown)
    );
    eprintln!(
        "    {}",
        p.dim("Check that it is your wallet's address; if not, run `webacp logout`.")
    );
    let identity = home.identity()?;
    match account::tell_relay(relay, &identity, &hostname(), Some((&owner.owner, &token))).await {
        Ok(answer) => {
            owner.token = None;
            home.save_owner(Some(&owner))?;
            if let Some(ends) = answer["account"]["trialEnds"].as_u64()
                && answer["account"]["member"] != true
            {
                eprintln!(
                    "    {}",
                    p.dim(&format!(
                        "Free until {}; then a membership keeps it working.",
                        ui::date(ends)
                    ))
                );
            }
        }
        Err(e) => eprintln!(
            "  {} The relay was not told yet ({e:#}); `webacp up` tries again.",
            p.yellow("!")
        ),
    }
    eprintln!(
        "    {}",
        p.dim("Sign in with the same wallet in a web app to use this computer from there.")
    );
    restart_if_sharing(home);
    Ok(())
}

/// `webacp logout`: belong to nobody; browsers signed in with the wallet are
/// refused from now on (pairings stay).
pub async fn logout(home: &Home, relay: &str) -> anyhow::Result<()> {
    let p = ui::Paint::err();
    let Some(owner) = home.owner()? else {
        eprintln!("  This computer is not signed in.");
        return Ok(());
    };
    // The program keys the owner made go with the owner: here first, then
    // their registrations at the relay.
    let programs: Vec<String> = home
        .grants()
        .unwrap_or_default()
        .into_iter()
        .filter(|g| g.kind == account::Kind::Program)
        .map(|g| g.key)
        .collect();
    home.save_owner(None)?;
    home.save_grants(&[])?;
    if let Err(e) = account::tell_relay(relay, &home.identity()?, &hostname(), None).await {
        eprintln!(
            "  {} The relay was not told ({e:#}); this computer refuses those browsers anyway.",
            p.yellow("!")
        );
    }
    unregister_programs(home, relay, &programs).await;
    eprintln!("  {} Signed out of {}.", p.green("✓"), owner.owner);
    restart_if_sharing(home);
    Ok(())
}

/// Remove program keys from the relay (§2.10), best effort: this computer
/// refuses them already. One that stays registered there only gets as far
/// as the relay; the relay tells it whether this computer is online.
pub async fn unregister_programs(home: &Home, relay: &str, keys: &[String]) {
    use account::Registry as _;
    if keys.is_empty() {
        return;
    }
    let Ok(identity) = home.identity() else {
        return;
    };
    let name = hostname();
    let registry = pairing::Registry {
        relay,
        identity: &identity,
        device_name: &name,
    };
    let mut failed = 0;
    for key in keys {
        if let Err(e) = registry.unregister(key).await {
            failed += 1;
            tracing::debug!("removing a program key from the relay: {e:#}");
        }
    }
    let p = ui::Paint::err();
    if failed == 0 {
        eprintln!(
            "  {} {} program key(s) removed here and at the relay.",
            p.green("✓"),
            keys.len()
        );
    } else {
        eprintln!(
            "  {} {failed} of {} program key(s) could not be removed at the relay (offline?); this computer refuses them anyway.",
            p.yellow("!"),
            keys.len()
        );
    }
}

/// The first time webacp is used on a computer (no owner, no pairing), and
/// someone is at the terminal: sign in first.
pub async fn first_login(home: &Home, relay: &str) -> anyhow::Result<()> {
    use std::io::IsTerminal as _;
    if home.owner()?.is_some() || !home.pairings()?.is_empty() || !std::io::stdin().is_terminal() {
        return Ok(());
    }
    let p = ui::Paint::err();
    eprintln!();
    eprintln!("  {}", p.bold("First, sign in with your wallet."));
    eprintln!("    {}", p.dim("Web apps you sign in to with the same wallet can then use this computer; nothing else can."));
    eprintln!();
    login(home, relay).await
}

/// A running `up` picks up a new owner by restarting (the service), or is told to.
fn restart_if_sharing(home: &Home) {
    if status::read(home).is_none() {
        return;
    }
    let p = ui::Paint::err();
    if service::runs_this() {
        match service::install(home) {
            Ok(_) => eprintln!("    {}", p.dim("Restarted the background service.")),
            Err(e) => {
                eprintln!("  Could not restart the service ({e:#}): run `webacp service install`.")
            }
        }
    } else {
        eprintln!(
            "    {}",
            p.dim("Restart `webacp up` for it to take effect.")
        );
    }
}
