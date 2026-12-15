//! `webacp update`.

use crate::admin::{service, update};
use crate::agents::shell_env;
use crate::device::home::Home;
use crate::ui;

/// `webacp update`: to the latest release, and restart the service on it.
pub async fn update(home: Home) -> anyhow::Result<()> {
    update::use_shell_proxy(&shell_env::capture().await.extra);
    let p = ui::Paint::err();
    let latest = update::latest().await?;
    if !update::newer(&latest, env!("CARGO_PKG_VERSION")) {
        eprintln!(
            "  {} webacp {} is the latest.",
            p.green("✓"),
            env!("CARGO_PKG_VERSION")
        );
        return Ok(());
    }
    update::install(&latest).await?;
    eprintln!(
        "  {} Updated webacp {} → {latest}.",
        p.green("✓"),
        env!("CARGO_PKG_VERSION")
    );
    if service::runs_this() {
        service::install(&home)?;
        eprintln!("    {}", p.dim("Restarted the background service."));
    }
    Ok(())
}
