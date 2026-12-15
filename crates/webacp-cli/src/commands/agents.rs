//! `webacp agents`.

use crate::agents::{self, managed, shell_env};
use crate::device::home::Home;
use crate::ui;

/// `webacp agents`: the agents this computer can serve.
pub async fn agents(home: Home) -> anyhow::Result<()> {
    let p = ui::Paint::out();
    let path = shell_env::agents_path(&home).await;
    println!();
    println!("  {}", p.bold("Agents on this computer"));
    println!();
    for spec in agents::all(&home.config()?.agents) {
        let (dot, state) = match spec.availability(&path) {
            agents::Availability::Ready => (ui::Dot::On, p.green("ready")),
            agents::Availability::NotInstalled => (ui::Dot::Off, p.dim("not set up here")),
            agents::Availability::MissingCommand(c) => {
                (ui::Dot::Off, p.dim(&format!("`{c}` not found")))
            }
        };
        let custom = if spec.custom {
            p.dim("  from config.toml")
        } else {
            String::new()
        };
        let custom = match spec
            .npm
            .as_ref()
            .and_then(|npm| managed::installed(&home, npm))
        {
            Some(found) => format!(
                "{custom}{}",
                p.dim(&format!("  {} (kept up to date by webacp)", found.version))
            ),
            None => custom,
        };
        println!(
            "  {} {:<17} {:<12} {state}{custom}",
            p.dot(dot),
            spec.name,
            p.dim(&spec.id)
        );
    }
    println!();
    println!(
        "  {}",
        p.dim(&format!(
            "Add any other ACP agent in {} with [[agents]].",
            ui::tilde(&home.dir().join("config.toml"))
        ))
    );
    println!();
    Ok(())
}
