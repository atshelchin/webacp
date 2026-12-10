//! Speech models fetched on first use (sherpa-onnx), kept under the data
//! directory. Downloaded into a temporary folder then moved into place, so a
//! half-downloaded model is never used. The person's disk, not the config dir.

use std::path::{Path, PathBuf};

use anyhow::{Context as _, bail};

struct Model {
    id: &'static str,
    url: &'static str,
    /// For an archive: the folder it unpacks into. Ignored for a single file.
    folder: &'static str,
    /// For a single-file model: its file name.
    file: Option<&'static str>,
    sha256: Option<&'static str>,
}

const MODELS: &[Model] = &[
    Model {
        id: "vits-zh-hf-fanchen-C",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-zh-hf-fanchen-C.tar.bz2",
        folder: "vits-zh-hf-fanchen-C/vits-zh-hf-fanchen-C",
        file: None,
        sha256: None,
    },
    Model {
        id: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.tar.bz2",
        folder: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
        file: None,
        sha256: None,
    },
    Model {
        id: "sherpa-onnx-pyannote-segmentation-3-0",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2",
        folder: "sherpa-onnx-pyannote-segmentation-3-0",
        file: None,
        sha256: None,
    },
    Model {
        id: "3dspeaker-campplus",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",
        folder: "",
        file: Some("3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx"),
        sha256: None,
    },
    Model {
        id: "vits-melo-tts-zh_en",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-melo-tts-zh_en.tar.bz2",
        folder: "vits-melo-tts-zh_en",
        file: None,
        sha256: None,
    },
    Model {
        id: "vits-ljs",
        url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-ljs.tar.bz2",
        folder: "vits-ljs",
        file: None,
        sha256: None,
    },
];

/// Whether `id` is a model this build knows how to fetch.
pub fn known(id: &str) -> bool {
    MODELS.iter().any(|m| m.id == id)
}

/// The model's folder, downloading it first if needed.
pub fn ensure(id: &str) -> Result<PathBuf, String> {
    let model = MODELS
        .iter()
        .find(|m| m.id == id)
        .ok_or_else(|| format!("unknown speech model {id}"))?;
    let root = crate::home::Home::locate()
        .map_err(|e| e.to_string())?
        .data_dir()
        .join("models");
    let target = root.join(id);
    let complete = match model.file {
        Some(file) => target.join(file).is_file(),
        None => target.is_dir(),
    };
    if complete {
        return Ok(target);
    }
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    download(model, &root).map_err(|e| e.to_string())?;
    Ok(target)
}

fn download(model: &Model, root: &Path) -> anyhow::Result<()> {
    if let Some(file) = model.file {
        // A single file model: straight into its folder.
        let target = root.join(model.id);
        std::fs::create_dir_all(&target)?;
        let path = target.join(file);
        tracing::info!(model = model.id, "downloading a speech model");
        fetch(model.url, &path)?;
        return Ok(());
    }
    let work = root.join(format!(".{}.installing-{}", model.id, std::process::id()));
    let _ = std::fs::remove_dir_all(&work);
    std::fs::create_dir_all(&work)?;
    let archive = work.join("model.tar.bz2");
    tracing::info!(model = model.id, "downloading a speech model");
    fetch(model.url, &archive)?;
    if let Some(want) = model.sha256
        && !sha256(&archive)?.eq_ignore_ascii_case(want)
    {
        let _ = std::fs::remove_dir_all(&work);
        bail!("the speech model does not match its checksum");
    }
    let status = std::process::Command::new("tar")
        .arg("-xf")
        .arg(&archive)
        .arg("-C")
        .arg(&work)
        .status()
        .context("running tar")?;
    if !status.success() {
        let _ = std::fs::remove_dir_all(&work);
        bail!("cannot unpack the speech model");
    }
    let unpacked = work.join(model.folder);
    if !unpacked.is_dir() {
        let _ = std::fs::remove_dir_all(&work);
        bail!("the speech model unpacked to an unexpected place");
    }
    let target = root.join(model.id);
    let _ = std::fs::remove_dir_all(&target);
    std::fs::rename(&unpacked, &target)?;
    let _ = std::fs::remove_dir_all(&work);
    Ok(())
}

/// Fetch `url` straight to `path` with curl (streams to disk; goes through the
/// login shell's proxy the way the updater does).
fn fetch(url: &str, path: &Path) -> anyhow::Result<()> {
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut command = std::process::Command::new(curl);
    command
        .args(["-fsSL", "--retry", "3", "--connect-timeout", "20", "-o"])
        .arg(path)
        .arg(url);
    for (name, value) in crate::update::proxy_env() {
        if std::env::var_os(&name).is_none() {
            command.env(&name, value);
        }
    }
    command.stdin(std::process::Stdio::null());
    let status = command.status().context("running curl")?;
    if !status.success() {
        bail!("downloading {url} failed");
    }
    Ok(())
}

/// A file's SHA-256, hex.
fn sha256(path: &Path) -> anyhow::Result<String> {
    use sha2::{Digest as _, Sha256};
    use std::io::Read as _;
    let mut file = std::fs::File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 1 << 16];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_models() {
        assert!(known("vits-zh-hf-fanchen-C"));
        assert!(known("sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"));
        assert!(known("sherpa-onnx-pyannote-segmentation-3-0"));
        assert!(known("3dspeaker-campplus"));
        assert!(!known("no-such-model"));
    }

    #[test]
    fn hashes_a_file() {
        let dir = std::env::temp_dir().join(format!("webacp-models-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("x");
        std::fs::write(&file, b"abc").unwrap();
        assert_eq!(
            sha256(&file).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
