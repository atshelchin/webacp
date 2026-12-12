//! Where speech lives on this computer: `<data dir>/speech/`, with the
//! speech program in `bin/` and each model in `models/<id>/`. A model counts
//! as installed when its `.installed` file lists exactly the sha256 of the
//! files the catalog names for it, so a catalog that changes a model's
//! files makes it due for reinstall.

use std::path::{Path, PathBuf};

use crate::catalog::{Catalog, Model};

pub struct Layout {
    root: PathBuf,
}

const MARKER: &str = ".installed";

impl Layout {
    /// `data_dir` is webacp's data folder (`Home::data_dir`).
    pub fn new(data_dir: &Path) -> Layout {
        Layout {
            root: data_dir.join("speech"),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn program(&self) -> PathBuf {
        self.root.join("bin").join(if cfg!(windows) {
            "webacp-speech.exe"
        } else {
            "webacp-speech"
        })
    }

    pub fn models_dir(&self) -> PathBuf {
        self.root.join("models")
    }

    pub fn model_dir(&self, id: &str) -> PathBuf {
        self.models_dir().join(id)
    }

    fn expected(model: &Model) -> String {
        let mut shas: Vec<&str> = model.files.iter().map(|f| f.sha256.as_str()).collect();
        shas.sort_unstable();
        shas.join("\n") + "\n"
    }

    pub fn is_installed(&self, id: &str, model: &Model) -> bool {
        std::fs::read_to_string(self.model_dir(id).join(MARKER))
            .is_ok_and(|s| s == Self::expected(model))
    }

    /// After every file is in place and checked.
    pub fn mark_installed(&self, id: &str, model: &Model) -> std::io::Result<()> {
        std::fs::write(self.model_dir(id).join(MARKER), Self::expected(model))
    }

    /// The catalog's models installed here.
    pub fn installed<'a>(&self, catalog: &'a Catalog) -> Vec<&'a str> {
        catalog
            .models
            .iter()
            .filter(|(id, m)| self.is_installed(id, m))
            .map(|(id, _)| id.as_str())
            .collect()
    }

    /// Languages ready to use: both their models installed.
    pub fn languages(&self, catalog: &Catalog) -> Vec<String> {
        let installed = self.installed(catalog);
        catalog
            .languages
            .iter()
            .filter(|(_, l)| {
                installed.contains(&l.stt.as_str()) && installed.contains(&l.tts.as_str())
            })
            .map(|(k, _)| k.clone())
            .collect()
    }
}
