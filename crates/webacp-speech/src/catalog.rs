//! The model catalog (`catalog.json`, compiled in): which models there are,
//! what engine runs each, its files, its voices, and which model and voice
//! each language uses by default. Changing a default model or voice, or
//! adding a model for an engine that exists, is an edit to the JSON.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

const CATALOG: &str = include_str!("../catalog.json");

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Catalog {
    pub version: u32,
    /// webacp's own copy of every file (`scripts/mirror.mjs`):
    /// `<mirror>/sha256/<hex>`.
    pub mirror: String,
    pub models: BTreeMap<String, Model>,
    /// Per language (BCP-47 primary subtag, plus `yue`): the defaults.
    pub languages: BTreeMap<String, Language>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Task {
    Stt,
    Tts,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Model {
    pub task: Task,
    /// The engine module that runs it (`engine::open_*`).
    pub engine: String,
    pub name: String,
    pub langs: Vec<String>,
    pub license: String,
    /// Output rate (TTS).
    #[serde(default)]
    pub rate: Option<u32>,
    /// Preset voices (TTS), in the order to offer them.
    #[serde(default)]
    pub voices: Vec<Voice>,
    pub files: Vec<File>,
    /// Engine-specific settings, read by the engine.
    #[serde(default)]
    pub options: serde_json::Value,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Voice {
    pub id: String,
    pub name: String,
    /// "female" / "male", when known.
    #[serde(default)]
    pub gender: Option<String>,
    /// Languages this voice suits, when not all of the model's.
    #[serde(default)]
    pub langs: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct File {
    /// Where it goes inside the model's folder.
    pub path: String,
    pub size: u64,
    pub sha256: String,
    /// Where it came from (pinned to a commit); the fallback when webacp's
    /// copy cannot be reached. None for files from this repository (the
    /// model's `LICENSE` and `NOTICE.md`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Files over 256 MiB are stored in parts, joined in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<Part>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Part {
    pub size: u64,
    pub sha256: String,
}

impl File {
    /// What to download from webacp's copy, in order: the whole file, or its parts.
    pub fn pieces(&self, mirror: &str) -> Vec<(String, u64, String)> {
        let url = |sha: &str| format!("{}/sha256/{sha}", mirror.trim_end_matches('/'));
        if self.parts.is_empty() {
            vec![(url(&self.sha256), self.size, self.sha256.clone())]
        } else {
            self.parts
                .iter()
                .map(|p| (url(&p.sha256), p.size, p.sha256.clone()))
                .collect()
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct Language {
    pub name: String,
    pub stt: String,
    pub tts: String,
    /// `model:voice`.
    pub voice: String,
}

impl Catalog {
    pub fn builtin() -> Catalog {
        serde_json::from_str(CATALOG).expect("catalog.json is valid (tested)")
    }

    /// The catalog's key for a language tag ([`language_key`]), when the
    /// catalog has that language.
    pub fn language_of(&self, tag: &str) -> Option<String> {
        let key = language_key(tag);
        self.languages.contains_key(&key).then_some(key)
    }

    /// The models a language needs (its recognizer and its voice).
    pub fn models_for(&self, lang: &str) -> Vec<&str> {
        let Some(l) = self.languages.get(lang) else {
            return vec![];
        };
        let mut out = vec![l.stt.as_str(), l.tts.as_str()];
        out.dedup();
        out
    }

    /// `model:voice` → the model and the voice, checked against the catalog.
    pub fn voice(&self, spec: &str) -> Option<(&str, &Model, &Voice)> {
        let (model, voice) = spec.split_once(':')?;
        let (id, m) = self.models.get_key_value(model)?;
        let v = m.voices.iter().find(|v| v.id == voice)?;
        Some((id.as_str(), m, v))
    }

    /// Total download size of some models.
    pub fn size_of<'a>(&self, models: impl IntoIterator<Item = &'a str>) -> u64 {
        models
            .into_iter()
            .filter_map(|m| self.models.get(m))
            .flat_map(|m| m.files.iter().map(|f| f.size))
            .sum()
    }
}

/// A language tag's catalog key: `zh-HK`, `zh-yue` and `yue` → `yue`;
/// otherwise the primary subtag, lowercased (`pt-BR` → `pt`).
pub fn language_key(tag: &str) -> String {
    let lower = tag.trim().replace('_', "-").to_ascii_lowercase();
    let mut parts = lower.split('-');
    let primary = parts.next().unwrap_or("");
    let rest: Vec<&str> = parts.collect();
    match primary {
        "yue" => "yue",
        "zh" if rest.iter().any(|p| matches!(*p, "hk" | "mo" | "yue")) => "yue",
        "cmn" => "zh",
        other => other,
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_catalog_is_consistent() {
        let c = Catalog::builtin();
        for (key, l) in &c.languages {
            for (task, id) in [(Task::Stt, &l.stt), (Task::Tts, &l.tts)] {
                let m = c
                    .models
                    .get(id)
                    .unwrap_or_else(|| panic!("{key}: no model {id}"));
                assert_eq!(m.task, task, "{key}: {id} is not {task:?}");
                assert!(
                    m.langs.iter().any(|x| x == key),
                    "{key}: {id} does not list it"
                );
            }
            let (model, _, voice) = c
                .voice(&l.voice)
                .unwrap_or_else(|| panic!("{key}: no voice {}", l.voice));
            assert_eq!(
                model, l.tts,
                "{key}: the default voice is not the default model's"
            );
            assert!(
                voice.langs.is_empty() || voice.langs.iter().any(|x| x == key),
                "{key}: {} does not speak it",
                l.voice
            );
        }
        for (id, m) in &c.models {
            assert!(!m.files.is_empty(), "{id}: no files");
            for f in &m.files {
                assert_eq!(f.sha256.len(), 64, "{id}/{}: sha256", f.path);
                assert!(
                    f.source
                        .as_deref()
                        .is_none_or(|s| s.starts_with("https://")),
                    "{id}/{}: source",
                    f.path
                );
                assert!(
                    !f.path.contains("..") && !f.path.starts_with('/'),
                    "{id}/{}: path",
                    f.path
                );
                if !f.parts.is_empty() {
                    assert_eq!(
                        f.parts.iter().map(|p| p.size).sum::<u64>(),
                        f.size,
                        "{id}/{}: parts",
                        f.path
                    );
                }
            }
            // Every model carries its license and notice, as in licenses/<model>/.
            for name in ["LICENSE", "NOTICE.md"] {
                let f = m
                    .files
                    .iter()
                    .find(|f| f.path == name)
                    .unwrap_or_else(|| panic!("{id}: no {name}"));
                let local = std::fs::read(format!(
                    "{}/licenses/{id}/{name}",
                    env!("CARGO_MANIFEST_DIR")
                ))
                .unwrap_or_else(|_| panic!("{id}: licenses/{id}/{name} is missing"));
                use sha2::Digest as _;
                let sha: String = sha2::Sha256::digest(&local)
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect();
                assert_eq!(
                    sha, f.sha256,
                    "{id}/{name} changed: run scripts/mirror.mjs {id}"
                );
            }
            if m.task == Task::Tts {
                assert!(
                    m.rate.is_some() && !m.voices.is_empty(),
                    "{id}: rate and voices"
                );
            }
        }
    }

    #[test]
    fn language_tags() {
        assert_eq!(language_key("zh-CN"), "zh");
        assert_eq!(language_key("zh_HK"), "yue");
        assert_eq!(language_key("yue"), "yue");
        assert_eq!(language_key("pt-BR"), "pt");
        assert_eq!(language_key("EN-us"), "en");
        assert_eq!(Catalog::builtin().language_of("xx"), None);
    }
}
