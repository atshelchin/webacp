//! `webacp apps` and `webacp revoke`.

use crate::config::DEFAULT_RELAY;
use crate::device::home::{self, Home};
use crate::device::{account, pairing};
use crate::ui;

use super::login::unregister_programs;

/// `webacp apps`: the paired web apps, then the browsers and program keys
/// the owner let in.
pub fn apps(home: Home) -> anyhow::Result<()> {
    pairing::list(&home)?;
    list_grants(&home)
}

/// `webacp revoke`.
pub async fn revoke(home: Home, app: String, relay: Option<String>) -> anyhow::Result<()> {
    let relay = relay
        .or(home.config()?.relay)
        .or_else(|| Some(DEFAULT_RELAY.to_string()));
    // A browser the owner signed in from (by origin or key), or a
    // program key (also by its name), else a pairing.
    let grants: Vec<account::Grant> = home
        .grants()?
        .into_iter()
        .filter(|g| {
            g.origin == app
                || (app.len() >= 6 && g.key.starts_with(&app))
                || (g.kind == account::Kind::Program && g.name == app)
        })
        .collect();
    if grants.is_empty() {
        return pairing::revoke(&home, relay.as_deref(), &app).await;
    }
    let mut programs = Vec::new();
    for g in &grants {
        account::revoke_key(&home, &g.key)?;
        if g.kind == account::Kind::Program {
            eprintln!(
                "Revoked the program key {:?} of {} (key {}…, made {}).",
                account::clean_label(&g.name),
                g.origin,
                g.key.get(..8).unwrap_or(&g.key),
                ui::date(g.issued)
            );
            programs.push(g.key.clone());
        } else {
            eprintln!(
                "Revoked {} (key {}…, signed in {}).",
                g.origin,
                g.key.get(..8).unwrap_or(&g.key),
                ui::date(g.issued)
            );
        }
    }
    if programs.len() < grants.len() {
        eprintln!(
            "A running `webacp up` disconnects it now. Revoke it at the relay too from the web app (Devices), so a computer that is off refuses it as well."
        );
    }
    if let Some(relay) = relay.as_deref() {
        unregister_programs(&home, relay, &programs).await;
    }
    // A pairing of the same origin goes too, as before; and a program
    // paired by code with the name a program key was revoked by.
    let by_name = grants
        .iter()
        .any(|g| g.kind == account::Kind::Program && g.name == app);
    if !home.pairings()?.iter().any(|p| {
        p.origin.as_deref() == Some(app.as_str())
            || (by_name && p.origin.is_none() && p.name == app)
    }) {
        return Ok(());
    }
    pairing::revoke(&home, relay.as_deref(), &app).await
}

/// The browsers the owner signed in from, and the keys the owner made for
/// programs, for `webacp apps`.
fn list_grants(home: &Home) -> anyhow::Result<()> {
    let p = ui::Paint::out();
    let Some(owner) = home.owner()? else {
        return Ok(());
    };
    let now = home::now_ms();
    let (programs, grants): (Vec<_>, Vec<_>) = home
        .grants()?
        .into_iter()
        .filter(|g| g.expires > now)
        .partition(|g| g.kind == account::Kind::Program);
    println!(
        "  {}",
        p.bold(&format!(
            "Signed in as {}",
            account::checksum(&owner.owner).unwrap_or(owner.owner)
        ))
    );
    println!();
    if grants.is_empty() {
        println!(
            "  {}",
            p.dim("No browser has used this computer through the account yet.")
        );
    }
    for g in &grants {
        // What a page says it is: shown, never obeyed (no terminal escapes).
        let label = account::clean_label(&g.label);
        let label = if label.is_empty() {
            String::new()
        } else {
            format!("{label} · ")
        };
        println!(
            "  {} {:<34} {}",
            p.green("●"),
            g.origin,
            p.dim(&format!(
                "{label}key {}… · last used {} · until {}",
                g.key.get(..8).unwrap_or(&g.key),
                ui::date(g.last_used),
                ui::date(g.expires)
            ))
        );
    }
    if !programs.is_empty() {
        println!();
        println!("  {}", p.bold("Keys for programs"));
        println!();
    }
    for g in &programs {
        let used = if g.last_used == 0 {
            "not used yet".to_string()
        } else {
            format!("last used {}", ui::date(g.last_used))
        };
        println!(
            "  {} {:<34} {}",
            p.cyan("◆"),
            g.origin,
            p.dim(&format!(
                "program {:?} · key {}… · {used} · until {}",
                account::clean_label(&g.name),
                g.key.get(..8).unwrap_or(&g.key),
                ui::date(g.expires)
            ))
        );
    }
    println!();
    println!(
        "  {}",
        p.dim("Revoke one with `webacp revoke <origin, key or program key name>`; sign out with `webacp logout`.")
    );
    println!();
    Ok(())
}
