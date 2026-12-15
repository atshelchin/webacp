//! `webacp service install | uninstall`.

use std::path::PathBuf;

use anyhow::Context as _;

use crate::admin::service;
use crate::device::home::Home;

use super::relay_or_config;

/// `webacp service install`: the folders given are saved as the ones to
/// share.
pub fn install(home: Home, roots: Vec<PathBuf>) -> anyhow::Result<()> {
    relay_or_config(None, &home)?;
    let mut config = home.config()?;
    if !roots.is_empty() || config.roots.is_empty() {
        let roots = if roots.is_empty() {
            vec![std::env::current_dir()?]
        } else {
            roots
        };
        config.roots = roots
            .iter()
            .map(|r| {
                r.canonicalize()
                    .with_context(|| format!("folder {}", r.display()))
            })
            .collect::<anyhow::Result<_>>()?;
        home.save_config(&config)?;
    }
    println!("Installed {}.", service::install(&home)?);
    println!(
        "Sharing {}.",
        config
            .roots
            .iter()
            .map(|r| r.display().to_string())
            .collect::<Vec<_>>()
            .join(", ")
    );
    Ok(())
}

/// `webacp service uninstall`.
pub fn uninstall() -> anyhow::Result<()> {
    println!("{}.", service::uninstall()?);
    Ok(())
}
