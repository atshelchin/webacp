//! `webacp speech`.

use crate::cli::SpeechAction;
use crate::device::home::Home;
use crate::{speech, ui};

/// `webacp speech [add|remove|voices]`.
pub async fn speech_command(home: &Home, action: Option<SpeechAction>) -> anyhow::Result<()> {
    let config = home.config()?;
    let speech = speech::Speech::new(&home.data_dir(), config.speech.clone());
    let p = ui::Paint::err();
    let mb = |bytes: u64| format!("{:.0} MB", bytes as f64 / 1e6);
    match action {
        None | Some(SpeechAction::Voices) => {
            let info = speech.info();
            let detailed = matches!(action, Some(SpeechAction::Voices));
            for (key, l) in info["languages"].as_object().into_iter().flatten() {
                let state = if l["installed"].as_bool() == Some(true) {
                    p.green("● installed")
                } else {
                    p.dim(&format!(
                        "○ {} to download",
                        mb(l["download"].as_u64().unwrap_or(0))
                    ))
                };
                let name = language_column(l["name"].as_str().unwrap_or(""));
                eprintln!(
                    "{key:<5} {name} {state}  voice {}",
                    l["voice"].as_str().unwrap_or("")
                );
                if detailed {
                    for v in l["voices"].as_array().into_iter().flatten() {
                        eprintln!(
                            "        {:<22} {} ({})",
                            v["id"].as_str().unwrap_or(""),
                            v["name"].as_str().unwrap_or(""),
                            v["model"].as_str().unwrap_or("")
                        );
                    }
                }
            }
            eprintln!();
            eprintln!("{}", p.dim("Models: models.webacp.dev (each with its license). Choose a voice: [speech.voices] in config.toml, e.g. ja = \"supertonic3:M1\"."));
            Ok(())
        }
        Some(SpeechAction::Add { lang }) => {
            let last = std::sync::Mutex::new(0u64);
            speech
                .install(std::slice::from_ref(&lang), &|v| {
                    let (done, total) = (
                        v["done"].as_u64().unwrap_or(0),
                        v["total"].as_u64().unwrap_or(0),
                    );
                    let mut last = last.lock().unwrap();
                    if done == total || done >= *last + 20_000_000 {
                        *last = done;
                        eprint!("\r  {} / {}   ", mb(done), mb(total));
                    }
                })
                .await
                .map_err(|e| anyhow::anyhow!(e))?;
            eprintln!("\r{} speech for {lang} is installed", p.green("✓"));
            Ok(())
        }
        Some(SpeechAction::Auto) => {
            let mut config = config;
            if config.speech.auto.is_none() {
                config.speech.auto = Some(true);
                home.save_config(&config)?;
            }
            Ok(())
        }
        Some(SpeechAction::Remove { lang }) => {
            let removed = speech.remove(&lang).map_err(|e| anyhow::anyhow!(e))?;
            if removed.is_empty() {
                eprintln!("nothing to remove for {lang}");
            } else {
                eprintln!("removed {}", removed.join(", "));
            }
            Ok(())
        }
    }
}

/// Pad by how wide the name shows: CJK characters take two columns.
fn language_column(name: &str) -> String {
    let wide = |c: char| matches!(c as u32, 0x1100..=0x115F | 0x2E80..=0xA4CF | 0xAC00..=0xD7A3 | 0xF900..=0xFAFF | 0xFF00..=0xFF60);
    // Rust's field width already counts one column per character.
    let width = 13usize.saturating_sub(name.chars().filter(|&c| wide(c)).count());
    format!("{name:<width$}")
}

#[test]
fn speech_language_columns_count_cjk_characters_twice() {
    for (name, padding) in [
        ("English", 6),
        ("Français", 5),
        ("普通话", 7),
        ("粵語", 9),
        ("日本語", 7),
        ("한국어", 7),
        ("日本語 English", 0),
    ] {
        assert_eq!(
            language_column(name),
            format!("{name}{}", " ".repeat(padding))
        );
    }
}
