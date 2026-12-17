//! Speech on this computer (`docs/DESIGN.md` §18): webacp's side of it.
//!
//! - Starts the speech program (`webacp-speech`) when a page first needs
//!   it and talks to it over its standard input and output
//!   (`webacp_speech::proto`); starts it again after it exits (it leaves
//!   by itself after ten idle minutes).
//! - Routes what it says back to the page that asked: speech streams are
//!   named `<channel>\x1f<page's stream>`.
//! - Installs languages: the program (from this release) and the models
//!   each language needs (from models.webacp.dev, the source as fallback),
//!   resumable, every file checked against the catalog's sha256.
//! - On the first start, installs the computer's own language in the
//!   background (`[speech] auto = false` turns that off).

// A voice call held by this computer (`call`), and voice messages for an
// agent that does not take audio (`voice`).
pub mod call;
mod takes;
pub mod voice;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use tokio::io::{AsyncBufReadExt as _, AsyncWriteExt as _, BufReader};
use tokio::sync::{mpsc, oneshot};
use webacp_speech::catalog::{Catalog, File as ModelFile, Task, language_key};
use webacp_speech::layout::Layout;
use webacp_speech::proto::{Event, Request};

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpeechConfig {
    /// `true` (set by the installer): install the computer's language in
    /// the background on the first start. `false`: never.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto: Option<bool>,
    /// The language to speak when a page does not say (default: the
    /// computer's).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    /// A voice per language, `model:voice` (`webacp speech voices`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub voices: BTreeMap<String, String>,
}

const SEP: char = '\u{1f}';

/// Words from a recording and the language heard, or why not.
type Heard = Result<Words, String>;

/// What a recognizer heard.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Words {
    pub text: String,
    /// The language heard, when the recognizer tells.
    pub lang: Option<String>,
    /// What kind of sound it mostly was, when the recognizer tells (`Speech`, `BGM` for music,
    /// `Cough`, `Laughter`, …): a few words heard in music are most likely not someone talking.
    pub sound: Option<String>,
}

/// A notification for a page: method and params.
pub type Push = mpsc::UnboundedSender<(String, Value)>;

pub struct Speech {
    pub catalog: Catalog,
    layout: Layout,
    settings: SpeechConfig,
    worker: tokio::sync::Mutex<Option<mpsc::UnboundedSender<String>>>,
    routes: Mutex<HashMap<String, Push>>,
    waiting: Mutex<HashMap<u64, oneshot::Sender<Heard>>>,
    next: AtomicU64,
    /// Installs going on, by a number of their own: `{lang, done, total}`.
    installing: Mutex<BTreeMap<u64, Value>>,
    /// One download of each model (and of the program) at a time; different
    /// ones go on side by side, so languages install in parallel.
    locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// What was said, kept to be said again the same way (`takes`).
    takes: Mutex<takes::Takes>,
}

/// The language this computer is set to, as a catalog key when the catalog
/// has it.
pub fn system_language(catalog: &Catalog) -> Option<String> {
    system_languages(catalog).into_iter().next()
}

/// The languages this computer is set to, in its order of preference, as
/// catalog keys the catalog has (macOS lists several: "en-CN", "zh-Hans-CN", …).
pub fn system_languages(catalog: &Catalog) -> Vec<String> {
    let mut tags: Vec<String> = Vec::new();
    if cfg!(target_os = "macos")
        && let Ok(out) = std::process::Command::new("defaults")
            .args(["read", "-g", "AppleLanguages"])
            .output()
    {
        // ( "zh-Hans-CN", "en-US" )
        let text = String::from_utf8_lossy(&out.stdout);
        tags.extend(
            text.split(['"', ',', '(', ')', '\n'])
                .map(str::trim)
                .filter(|t| t.len() >= 2)
                .map(String::from),
        );
    }
    if cfg!(windows)
        && let Ok(out) = std::process::Command::new("powershell")
            .args([
                "-NoProfile",
                "-Command",
                "[System.Globalization.CultureInfo]::CurrentUICulture.Name",
            ])
            .output()
    {
        tags.push(String::from_utf8_lossy(&out.stdout).trim().to_string());
    }
    for var in ["LC_ALL", "LC_MESSAGES", "LANG", "LANGUAGE"] {
        if let Ok(v) = std::env::var(var) {
            tags.extend(
                v.split(':')
                    .map(|t| t.split('.').next().unwrap_or("").to_string()),
            );
        }
    }
    tags.into_iter()
        .filter(|t| !t.is_empty() && t != "C" && t != "POSIX")
        .map(|t| {
            // Traditional Chinese for Hong Kong and Macau is Cantonese; "zh-Hant-TW" stays Mandarin.
            let lower = t.to_ascii_lowercase().replace('_', "-");
            if lower.starts_with("zh") && (lower.contains("-hk") || lower.contains("-mo")) {
                "yue".to_string()
            } else {
                language_key(&t)
            }
        })
        .filter(|k| catalog.languages.contains_key(k))
        .fold(Vec::new(), |mut out, k| {
            if !out.contains(&k) {
                out.push(k);
            }
            out
        })
}

/// What to install when no language is named: the computer's first two
/// languages (people often keep their own language second to English), or
/// English.
pub fn computer_languages(catalog: &Catalog) -> Vec<String> {
    let mut langs: Vec<String> = system_languages(catalog).into_iter().take(2).collect();
    if langs.is_empty() {
        langs.push("en".into());
    }
    langs
}

impl Speech {
    pub fn new(data_dir: &Path, settings: SpeechConfig) -> Arc<Speech> {
        Arc::new(Speech {
            catalog: Catalog::builtin(),
            layout: Layout::new(data_dir),
            settings,
            worker: tokio::sync::Mutex::new(None),
            routes: Mutex::new(HashMap::new()),
            waiting: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            installing: Mutex::new(BTreeMap::new()),
            locks: Mutex::new(HashMap::new()),
            takes: Mutex::new(takes::Takes::default()),
        })
    }

    pub fn layout(&self) -> &Layout {
        &self.layout
    }

    /// Languages ready to use here.
    pub fn languages(&self) -> Vec<String> {
        self.layout.languages(&self.catalog)
    }

    /// The language to use for a page's `lang` (a BCP-47 tag), or the
    /// default one.
    fn resolve_lang(&self, tag: Option<&str>) -> Result<String, String> {
        let installed = self.languages();
        if let Some(tag) = tag.filter(|t| !t.trim().is_empty()) {
            let key = language_key(tag);
            if !self.catalog.languages.contains_key(&key) {
                return Err(format!("webacp has no speech for {tag:?}"));
            }
            if !installed.contains(&key) {
                return Err(format!(
                    "speech for {tag:?} is not installed on this computer (`webacp speech add {key}`)"
                ));
            }
            return Ok(key);
        }
        let preferred = self
            .settings
            .lang
            .as_deref()
            .map(language_key)
            .or_else(|| system_language(&self.catalog));
        preferred
            .filter(|k| installed.contains(k))
            .or_else(|| installed.first().cloned())
            .ok_or_else(|| {
                "no speech is installed on this computer (`webacp speech add <language>`)"
                    .to_string()
            })
    }

    /// The voice for `lang`: the page's choice when it is a voice of an
    /// installed model that speaks it, else the configured one, else the
    /// catalog's default.
    fn resolve_voice(&self, lang: &str, wanted: Option<&str>) -> String {
        let usable = |spec: &str| {
            self.catalog.voice(spec).is_some_and(|(id, m, v)| {
                m.task == Task::Tts
                    && m.langs.iter().any(|l| l == lang)
                    && (v.langs.is_empty() || v.langs.iter().any(|l| l == lang))
                    && self.layout.is_installed(id, m)
            })
        };
        if let Some(w) = wanted.filter(|w| usable(w)) {
            return w.to_string();
        }
        if let Some(v) = self.settings.voices.get(lang).filter(|v| usable(v)) {
            return v.clone();
        }
        self.catalog.languages[lang].voice.clone()
    }

    /// The program to run: `WEBACP_SPEECH_BIN`, one next to this webacp
    /// (a build tree), or the installed one.
    fn program(&self) -> Option<PathBuf> {
        if let Some(p) = std::env::var_os("WEBACP_SPEECH_BIN") {
            return Some(PathBuf::from(p));
        }
        let name = if cfg!(windows) {
            "webacp-speech.exe"
        } else {
            "webacp-speech"
        };
        if let Some(beside) = std::env::current_exe()
            .ok()
            .and_then(|e| e.parent().map(|d| d.join(name)))
            && beside.is_file()
        {
            return Some(beside);
        }
        let installed = self.layout.program();
        installed.is_file().then_some(installed)
    }

    async fn send(self: &Arc<Self>, request: &Request) -> Result<(), String> {
        let line = serde_json::to_string(request).map_err(|e| e.to_string())?;
        let mut worker = self.worker.lock().await;
        if let Some(tx) = worker.as_ref()
            && tx.send(line.clone()).is_ok()
        {
            return Ok(());
        }
        let tx = self.spawn()?;
        tx.send(line)
            .map_err(|_| "the speech program stopped".to_string())?;
        *worker = Some(tx);
        Ok(())
    }

    fn spawn(self: &Arc<Self>) -> Result<mpsc::UnboundedSender<String>, String> {
        let program = self
            .program()
            .ok_or("the speech program is not installed (`webacp speech add <language>`)")?;
        let mut child = tokio::process::Command::new(&program)
            .arg("--models")
            .arg(self.layout.models_dir())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::inherit())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| format!("cannot start {}: {e}", program.display()))?;
        tracing::info!(program = %program.display(), "speech program started");
        let mut stdin = child.stdin.take().expect("piped");
        let stdout = child.stdout.take().expect("piped");
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        tokio::spawn(async move {
            while let Some(line) = rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err()
                    || stdin.write_all(b"\n").await.is_err()
                {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });
        let me = self.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                match serde_json::from_str::<Event>(&line) {
                    Ok(event) => me.dispatch(event),
                    Err(e) => tracing::warn!("speech program said something unreadable: {e}"),
                }
            }
            let _ = child.wait().await;
            tracing::info!("speech program exited");
            // Whatever was waiting for it will not get an answer now.
            for (_, waiter) in me.waiting.lock().unwrap().drain() {
                let _ = waiter.send(Err("the speech program stopped".into()));
            }
            *me.worker.lock().await = None;
        });
        Ok(tx)
    }

    fn route(&self, stream: &str) -> Option<(Push, String)> {
        let (channel, page_stream) = stream.split_once(SEP)?;
        let push = self.routes.lock().unwrap().get(channel).cloned()?;
        Some((push, page_stream.to_string()))
    }

    fn dispatch(&self, event: Event) {
        match event {
            Event::Ready { version } => tracing::debug!(version, "speech program ready"),
            Event::Audio {
                stream,
                seq,
                rate,
                pcm,
                text,
            } => {
                self.takes.lock().unwrap().piece(
                    &stream,
                    &takes::Piece {
                        seq,
                        rate,
                        pcm: pcm.clone(),
                        text: text.clone(),
                    },
                );
                if let Some((push, page)) = self.route(&stream) {
                    let mut params = json!({ "stream": page, "seq": seq, "rate": rate, "data": pcm, "mimeType": "audio/pcm;encoding=s16le" });
                    if let Some(text) = text {
                        params["text"] = json!(text);
                    }
                    let _ = push.send(("_webacp/speech/audio".into(), params));
                }
            }
            Event::Done { stream, stopped } => {
                self.takes.lock().unwrap().done(&stream, stopped);
                if let Some((push, page)) = self.route(&stream) {
                    let _ = push.send((
                        "_webacp/speech/done".into(),
                        json!({ "stream": page, "stopped": stopped }),
                    ));
                }
            }
            Event::Transcript {
                id,
                text,
                lang,
                sound,
            } => {
                if let Some(w) = self.waiting.lock().unwrap().remove(&id) {
                    let _ = w.send(Ok(Words { text, lang, sound }));
                }
            }
            Event::Error {
                stream,
                id,
                message,
            } => {
                if let Some(s) = &stream {
                    self.takes.lock().unwrap().stopped(s);
                }
                if let Some(id) = id
                    && let Some(w) = self.waiting.lock().unwrap().remove(&id)
                {
                    let _ = w.send(Err(message.clone()));
                }
                match stream.as_deref().and_then(|s| self.route(s)) {
                    Some((push, page)) => {
                        let _ = push.send((
                            "_webacp/speech/error".into(),
                            json!({ "stream": page, "message": message }),
                        ));
                    }
                    None if id.is_none() => tracing::warn!("speech program: {message}"),
                    None => {}
                }
            }
        }
    }

    /// `_webacp/speech/say`: speak text a page sends (more may follow).
    pub async fn say(
        self: &Arc<Self>,
        channel: &str,
        push: &Push,
        params: &Value,
    ) -> Result<Value, String> {
        let stream = params
            .get("stream")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty() && s.len() <= 200)
            .unwrap_or("default");
        let text = params.get("text").and_then(Value::as_str).unwrap_or("");
        if text.len() > 100_000 {
            return Err("at most 100000 characters at a time".into());
        }
        let lang = self.resolve_lang(params.get("lang").and_then(Value::as_str))?;
        // The page's voice per language (`voices`), and for this text (`voice`).
        let chosen = |l: &str| {
            params
                .pointer(&format!("/voices/{l}"))
                .and_then(Value::as_str)
        };
        let voice = self.resolve_voice(
            &lang,
            params
                .get("voice")
                .and_then(Value::as_str)
                .or_else(|| chosen(&lang)),
        );
        let more = params.get("more").and_then(Value::as_bool).unwrap_or(false);
        let flush = params
            .get("flush")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        self.routes
            .lock()
            .unwrap()
            .insert(channel.to_string(), push.clone());
        // Sentences in another installed language are said with that language's voice.
        let others = self
            .languages()
            .into_iter()
            .filter(|l| *l != lang)
            .map(|l| {
                let v = self.resolve_voice(&l, chosen(&l));
                (l, v)
            })
            .collect();
        let full = format!("{channel}{SEP}{stream}");
        let voices = takes::prefix(&lang, &voice, &others);
        {
            let mut takes = self.takes.lock().unwrap();
            // The whole of a text said before, the same voices: its take again, the same sound.
            if !more
                && !takes.going(&full)
                && let Some(take) = takes.find(&takes::key(&lang, &voice, &others, text))
            {
                drop(takes);
                tracing::debug!(stream, pieces = take.len(), "said again from its take");
                for p in take.iter() {
                    let mut params = json!({ "stream": stream, "seq": p.seq, "rate": p.rate, "data": p.pcm, "mimeType": "audio/pcm;encoding=s16le" });
                    if let Some(text) = &p.text {
                        params["text"] = json!(text);
                    }
                    let _ = push.send(("_webacp/speech/audio".into(), params));
                }
                let _ = push.send((
                    "_webacp/speech/done".into(),
                    json!({ "stream": stream, "stopped": false }),
                ));
                return Ok(
                    json!({ "stream": stream, "lang": lang, "voice": voice, "rate": 24_000 }),
                );
            }
            takes.said(&full, &voices, text);
        }
        self.send(&Request::Say {
            stream: full,
            text: text.into(),
            lang: lang.clone(),
            voice: voice.clone(),
            more,
            flush,
            others,
        })
        .await?;
        Ok(json!({ "stream": stream, "lang": lang, "voice": voice, "rate": 24_000 }))
    }

    /// `_webacp/speech/stop`: one stream of the page's, or all of them.
    pub async fn stop(self: &Arc<Self>, channel: &str, stream: Option<&str>) {
        if self.worker.lock().await.is_none() {
            return;
        }
        let name = match stream {
            Some(s) => format!("{channel}{SEP}{s}"),
            None => format!("{channel}{SEP}*"),
        };
        self.takes.lock().unwrap().stopped(&name);
        let _ = self.send(&Request::Stop { stream: name }).await;
    }

    /// A page left: stop what it was saying.
    pub async fn forget(self: &Arc<Self>, channel: &str) {
        if self.routes.lock().unwrap().remove(channel).is_some() {
            self.stop(channel, None).await;
        }
    }

    /// Words from a recording (a WAV file, base64).
    /// Words from a recording (a WAV file, base64). With a language, its
    /// recognizer hears it. Without one, when recognizers for East Asian and
    /// European languages are both installed: SenseVoice first (it tells
    /// Mandarin, Cantonese, Japanese and Korean apart, at about a fiftieth of
    /// real time); anything else goes to the other recognizer (Parakeet,
    /// better at English and the European languages).
    pub async fn transcribe(
        self: &Arc<Self>,
        wav: &str,
        lang: Option<&str>,
    ) -> Result<Words, String> {
        let hint = lang.map(language_key);
        let installed = self.languages();
        let heard = self.transcribe_with(wav, hint, &installed).await?;
        // The reply is most likely in the language just heard: load its voice now, not when the reply comes.
        if let Some(l) = heard
            .lang
            .as_deref()
            .filter(|l| installed.iter().any(|x| x == l))
        {
            let voice = self.resolve_voice(l, None);
            if let Some((model, _)) = voice.split_once(':') {
                let _ = self
                    .send(&Request::Warm {
                        models: vec![model.to_string()],
                    })
                    .await;
            }
        }
        Ok(heard)
    }

    async fn transcribe_with(
        self: &Arc<Self>,
        wav: &str,
        hint: Option<String>,
        installed: &[String],
    ) -> Result<Words, String> {
        let pick = |l: &str| {
            installed
                .iter()
                .any(|x| x == l)
                .then(|| self.catalog.languages[l].stt.clone())
        };
        if let Some(model) = hint.as_deref().and_then(pick) {
            return self.recognize(wav, model, hint).await;
        }
        let mut models: Vec<String> = installed.iter().filter_map(|l| pick(l)).collect();
        models.sort();
        models.dedup();
        // The default language's recognizer first, unless SenseVoice is there to sort the East Asian ones out.
        let default = self.resolve_lang(None).ok().and_then(|l| pick(&l));
        let first = if models.iter().any(|m| m == "sensevoice") {
            "sensevoice".to_string()
        } else {
            default
                .clone()
                .or_else(|| models.first().cloned())
                .ok_or("no speech recognition is installed on this computer")?
        };
        let heard = self.recognize(wav, first.clone(), None).await?;
        let east = matches!(heard.lang.as_deref(), Some("zh" | "yue" | "ja" | "ko"));
        let other = models.iter().find(|m| **m != first).cloned();
        match other {
            Some(other) if !east => match self.recognize(wav, other, None).await {
                // Nothing from it where the first heard words (Parakeet now and then
                // hears nothing in a room's faint noise): those words.
                // The second recognizer may not tell what kind of sound it was: the first one's says.
                Ok(second) if !second.text.trim().is_empty() || heard.text.trim().is_empty() => {
                    Ok(Words {
                        sound: second.sound.or(heard.sound),
                        ..second
                    })
                }
                Ok(_) => Ok(heard),
                Err(error) if heard.text.trim().is_empty() => Err(error),
                Err(error) => {
                    tracing::warn!(
                        "the second recognizer failed ({error}); the first one's words are kept"
                    );
                    Ok(heard)
                }
            },
            _ => Ok(heard),
        }
    }

    async fn recognize(
        self: &Arc<Self>,
        wav: &str,
        model: String,
        lang: Option<String>,
    ) -> Result<Words, String> {
        // A send can fail, or the caller can leave while we wait. In both
        // cases the worker may never send an event to clear this entry.
        struct Pending<'a>(&'a Speech, u64);
        impl Drop for Pending<'_> {
            fn drop(&mut self) {
                self.0.waiting.lock().unwrap().remove(&self.1);
            }
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.waiting.lock().unwrap().insert(id, tx);
        let _pending = Pending(self, id);
        self.send(&Request::Transcribe {
            id,
            wav: wav.to_string(),
            model,
            lang,
        })
        .await?;
        match tokio::time::timeout(Duration::from_secs(120), rx).await {
            Ok(Ok(result)) => result,
            _ => Err("speech recognition took too long".into()),
        }
    }

    /// Load a language's models ahead of use.
    pub async fn warm(self: &Arc<Self>, lang: Option<&str>) -> bool {
        let Ok(lang) = self.resolve_lang(lang) else {
            return false;
        };
        let voice = self.resolve_voice(&lang, None);
        let tts = voice
            .split_once(':')
            .map(|(m, _)| m.to_string())
            .unwrap_or_default();
        let stt = self.catalog.languages[&lang].stt.clone();
        self.send(&Request::Warm {
            models: vec![stt, tts],
        })
        .await
        .is_ok()
    }

    /// `_webacp/speech/info`.
    pub fn info(&self) -> Value {
        let installed = self.languages();
        let languages: serde_json::Map<String, Value> = self
            .catalog
            .languages
            .iter()
            .map(|(key, l)| {
                let models = self.catalog.models_for(key);
                let missing: Vec<&str> =
                    models.iter().copied().filter(|m| !self.layout.is_installed(m, &self.catalog.models[*m])).collect();
                let voices: Vec<Value> = self
                    .catalog
                    .models
                    .iter()
                    .filter(|(id, m)| m.task == Task::Tts && m.langs.contains(key) && self.layout.is_installed(id, m) || **id == l.tts)
                    .flat_map(|(id, m)| {
                        m.voices
                            .iter()
                            .filter(|v| v.langs.is_empty() || v.langs.contains(key))
                            .map(move |v| json!({ "id": format!("{id}:{}", v.id), "name": v.name, "gender": v.gender, "model": m.name }))
                    })
                    .collect();
                let value = json!({
                    "name": l.name,
                    "installed": installed.contains(key),
                    "download": self.catalog.size_of(missing.iter().copied()),
                    "voice": if installed.contains(key) { json!(self.resolve_voice(key, None)) } else { json!(l.voice) },
                    "voices": voices,
                    "recognizer": self.catalog.models[&l.stt].name,
                });
                (key.clone(), value)
            })
            .collect();
        json!({
            "engine": "webacp-speech",
            "installed": installed,
            "default": self.resolve_lang(None).ok(),
            // What `_webacp/speech/install` with no language installs.
            "computer": system_language(&self.catalog).unwrap_or_else(|| "en".into()),
            "computerLanguages": computer_languages(&self.catalog),
            "languages": languages,
            "installing": self.installing.lock().unwrap().values().cloned().collect::<Vec<_>>(),
            "rate": 24_000,
        })
    }

    /// Install languages: the program if missing, then each model they need.
    /// `progress` hears `{lang, done, total}` (bytes) as it goes.
    pub async fn install(
        self: &Arc<Self>,
        langs: &[String],
        progress: &(dyn Fn(Value) + Send + Sync),
    ) -> Result<(), String> {
        // No language named: this computer's own (English when the catalog has no speech for it).
        let computer;
        let langs = if langs.is_empty() {
            computer = computer_languages(&self.catalog);
            &computer[..]
        } else {
            langs
        };
        let mut keys = Vec::new();
        for tag in langs {
            let key = language_key(tag);
            if !self.catalog.languages.contains_key(&key) {
                return Err(format!("webacp has no speech for {tag:?}"));
            }
            keys.push(key);
        }
        let mut models: Vec<String> = Vec::new();
        for key in &keys {
            for m in self.catalog.models_for(key) {
                if !models.iter().any(|x| x == m)
                    && !self.layout.is_installed(m, &self.catalog.models[m])
                {
                    models.push(m.to_string());
                }
            }
        }
        let label = keys.join(",");
        let total = self.catalog.size_of(models.iter().map(String::as_str));
        let done = Arc::new(AtomicU64::new(0));
        let me = self.next.fetch_add(1, Ordering::Relaxed);
        let report = |done: u64| {
            let v = json!({ "lang": label, "done": done, "total": total });
            self.installing.lock().unwrap().insert(me, v.clone());
            progress(v);
        };
        report(0);
        let result = async {
            {
                let lock = self.lock_for("\u{0}program");
                let _one = lock.lock().await;
                self.ensure_program().await?;
            }
            // Models another install is getting (a language that shares them) wait at the back: this one's own
            // come first, so languages install side by side.
            let mut queue: std::collections::VecDeque<&String> = models.iter().collect();
            let mut skipped = 0;
            while let Some(id) = queue.pop_front() {
                let model = &self.catalog.models[id];
                let lock = self.lock_for(id);
                let _one = match lock.clone().try_lock_owned() {
                    Ok(guard) => guard,
                    Err(_) if skipped < queue.len() + 1 && !queue.is_empty() => {
                        skipped += 1;
                        queue.push_back(id);
                        continue;
                    }
                    Err(_) => lock.clone().lock_owned().await,
                };
                skipped = 0;
                if self.layout.is_installed(id, model) {
                    done.fetch_add(model.files.iter().map(|f| f.size).sum(), Ordering::Relaxed);
                    report(done.load(Ordering::Relaxed));
                    continue;
                }
                let dir = self.layout.model_dir(id);
                std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
                for file in &model.files {
                    let base = done.load(Ordering::Relaxed);
                    let dest = dir.join(&file.path);
                    fetch(&self.catalog.mirror, file, &dest, &|n| report(base + n)).await?;
                    done.fetch_add(file.size, Ordering::Relaxed);
                    report(done.load(Ordering::Relaxed));
                }
                self.layout
                    .mark_installed(id, model)
                    .map_err(|e| e.to_string())?;
                tracing::info!(model = %id, "speech model installed");
            }
            Ok::<(), String>(())
        }
        .await;
        self.installing.lock().unwrap().remove(&me);
        result
    }

    fn lock_for(&self, key: &str) -> Arc<tokio::sync::Mutex<()>> {
        self.locks
            .lock()
            .unwrap()
            .entry(key.to_string())
            .or_default()
            .clone()
    }

    /// Remove a language's models (those no other installed language uses).
    pub fn remove(&self, tag: &str) -> Result<Vec<String>, String> {
        let key = language_key(tag);
        if !self.catalog.languages.contains_key(&key) {
            return Err(format!("webacp has no speech for {tag:?}"));
        }
        let keep: Vec<&str> = self
            .languages()
            .iter()
            .filter(|l| **l != key)
            .flat_map(|l| self.catalog.models_for(l))
            .collect();
        let mut removed = Vec::new();
        for m in self.catalog.models_for(&key) {
            if !keep.contains(&m) {
                let dir = self.layout.model_dir(m);
                if dir.exists() {
                    std::fs::remove_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
                    removed.push(m.to_string());
                }
            }
        }
        Ok(removed)
    }

    /// The speech program of this webacp's version, from its release.
    async fn ensure_program(&self) -> Result<(), String> {
        if self.program().is_some_and(|p| p != self.layout.program()) {
            return Ok(()); // WEBACP_SPEECH_BIN or a build tree
        }
        let stamp = self.layout.root().join("bin").join("VERSION");
        let version = env!("CARGO_PKG_VERSION");
        if self.layout.program().is_file()
            && std::fs::read_to_string(&stamp).is_ok_and(|v| v.trim() == version)
        {
            return Ok(());
        }
        let target =
            program_target().ok_or("there is no prebuilt speech program for this computer")?;
        let archive = if cfg!(windows) {
            format!("webacp-speech-{target}.zip")
        } else {
            format!("webacp-speech-{target}.tar.gz")
        };
        let base = format!(
            "https://github.com/{}/releases/download/v{version}",
            crate::admin::update::repo()
        );
        let bin = self.layout.root().join("bin");
        std::fs::create_dir_all(&bin).map_err(|e| e.to_string())?;
        let file = bin.join(&archive);
        curl(&format!("{base}/{archive}.sha256"), &bin.join("sum"), false).await?;
        let sum = std::fs::read_to_string(bin.join("sum")).unwrap_or_default();
        let expected = sum.split_whitespace().next().unwrap_or("").to_lowercase();
        curl(&format!("{base}/{archive}"), &file, false).await?;
        if sha256_file(&file).await? != expected {
            let _ = std::fs::remove_file(&file);
            return Err("the speech program download does not match its checksum".into());
        }
        let status = tokio::process::Command::new("tar")
            .arg("-xf")
            .arg(&file)
            .arg("-C")
            .arg(&bin)
            .status()
            .await
            .map_err(|e| format!("tar: {e}"))?;
        let _ = std::fs::remove_file(&file);
        let _ = std::fs::remove_file(bin.join("sum"));
        if !status.success() {
            return Err(format!("cannot unpack {archive}"));
        }
        std::fs::write(&stamp, version).map_err(|e| e.to_string())?;
        // A running program of the old version goes; the next request starts the new one.
        Ok(())
    }
}

/// The release target of the speech program for this computer: glibc on
/// Linux (ONNX Runtime has no musl build); none for Intel Macs (nor an
/// Intel-Mac build).
pub fn program_target() -> Option<&'static str> {
    Some(match crate::admin::update::TARGET? {
        "x86_64-unknown-linux-musl" => "x86_64-unknown-linux-gnu",
        "aarch64-unknown-linux-musl" => "aarch64-unknown-linux-gnu",
        "x86_64-apple-darwin" => return None,
        other => other,
    })
}

async fn sha256_file(path: &Path) -> Result<String, String> {
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        use std::io::Read as _;
        let mut f = std::fs::File::open(&path).map_err(|e| format!("{}: {e}", path.display()))?;
        let mut hash = Sha256::new();
        let mut buf = vec![0u8; 1 << 20];
        loop {
            let n = f.read(&mut buf).map_err(|e| e.to_string())?;
            if n == 0 {
                break;
            }
            hash.update(&buf[..n]);
        }
        Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

const CURL: &str = if cfg!(windows) { "curl.exe" } else { "curl" };

/// Download with the system's curl (it uses proxies the way the installer
/// does). With `resume`, a partial file is continued, and a broken
/// connection is picked up where it stopped, again and again while it gets
/// somewhere (curl's own retry starts the file over from where that run began).
async fn curl(url: &str, dest: &Path, resume: bool) -> Result<(), String> {
    download(tokio::process::Command::new(CURL), url, dest, resume).await
}

// HTTP/1.1: long HTTP/2 transfers through some proxies break with PROTOCOL_ERROR.
const CURL_OPTIONS: &[&str] = &[
    "-fsSL",
    "--http1.1",
    "--connect-timeout",
    "20",
    "--speed-limit",
    "1024",
    "--speed-time",
    "60",
];

async fn download(
    mut command: tokio::process::Command,
    url: &str,
    dest: &Path,
    resume: bool,
) -> Result<(), String> {
    command.args(CURL_OPTIONS);
    if resume {
        command.args(["-C", "-"]);
    }
    command.arg("-o").arg(dest).arg(url).kill_on_drop(true);
    let size = || std::fs::metadata(dest).map(|m| m.len()).unwrap_or(0);
    let mut stuck = 0;
    loop {
        let before = size();
        let status = command.status().await.map_err(|e| format!("curl: {e}"))?;
        if status.success() {
            return Ok(());
        }
        // 33: the server cannot resume (the file is already whole, or it changed).
        if !resume || status.code() == Some(33) {
            return Err(format!("cannot download {url}"));
        }
        stuck = if size() > before { 0 } else { stuck + 1 };
        if stuck >= 4 {
            return Err(format!("cannot download {url}"));
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

/// One model file into place: from webacp's copy (in parts when it is
/// stored in parts), else from its source; checked; then renamed in.
async fn fetch(
    mirror: &str,
    file: &ModelFile,
    dest: &Path,
    progress: &(dyn Fn(u64) + Send + Sync),
) -> Result<(), String> {
    if dest.is_file()
        && std::fs::metadata(dest).map(|m| m.len()).ok() == Some(file.size)
        && sha256_file(dest).await? == file.sha256
    {
        return Ok(());
    }
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let partial = dest.with_extension(format!(
        "{}.part",
        dest.extension().and_then(|e| e.to_str()).unwrap_or("")
    ));
    let from_mirror = async {
        let pieces = file.pieces(mirror);
        let mut before = 0u64;
        for (i, (url, size, sha)) in pieces.iter().enumerate() {
            let piece = if pieces.len() == 1 {
                partial.clone()
            } else {
                partial.with_extension(format!("part{i}"))
            };
            let have = std::fs::metadata(&piece).map(|m| m.len()).unwrap_or(0);
            if have != *size || sha256_file(&piece).await? != *sha {
                if have > *size {
                    let _ = std::fs::remove_file(&piece);
                }
                // Continue what is there; when that does not check out (a partial file
                // spoiled by a broken connection), once more from the start.
                let mut good = false;
                for _ in 0..2 {
                    watch(curl(url, &piece, true), &piece, before, progress).await?;
                    if sha256_file(&piece).await? == *sha {
                        good = true;
                        break;
                    }
                    let _ = std::fs::remove_file(&piece);
                }
                if !good {
                    return Err(format!("{url} does not match its checksum"));
                }
            }
            before += size;
        }
        if pieces.len() > 1 {
            // Join the parts.
            let mut out = tokio::fs::File::create(&partial)
                .await
                .map_err(|e| e.to_string())?;
            for i in 0..pieces.len() {
                let piece = partial.with_extension(format!("part{i}"));
                let mut input = tokio::fs::File::open(&piece)
                    .await
                    .map_err(|e| e.to_string())?;
                tokio::io::copy(&mut input, &mut out)
                    .await
                    .map_err(|e| e.to_string())?;
            }
            out.flush().await.map_err(|e| e.to_string())?;
            for i in 0..pieces.len() {
                let _ = std::fs::remove_file(partial.with_extension(format!("part{i}")));
            }
        }
        Ok::<(), String>(())
    }
    .await;
    if let Err(e) = from_mirror {
        let Some(source) = &file.source else {
            return Err(e);
        };
        tracing::warn!("{e}; trying the model's source");
        let _ = std::fs::remove_file(&partial);
        watch(curl(source, &partial, true), &partial, 0, progress).await?;
    }
    if sha256_file(&partial).await? != file.sha256 {
        let _ = std::fs::remove_file(&partial);
        return Err(format!("{} does not match its checksum", file.path));
    }
    std::fs::rename(&partial, dest).map_err(|e| e.to_string())
}

/// Run a download, reporting how much of it is on disk every half second.
async fn watch(
    download: impl std::future::Future<Output = Result<(), String>>,
    path: &Path,
    before: u64,
    progress: &(dyn Fn(u64) + Send + Sync),
) -> Result<(), String> {
    tokio::pin!(download);
    let mut tick = tokio::time::interval(Duration::from_millis(500));
    loop {
        tokio::select! {
            result = &mut download => return result,
            _ = tick.tick() => progress(before + std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)),
        }
    }
}

/// Install the computer's languages in the background (each once: the
/// `.auto` file lists those done, so one removed by hand is not brought back).
pub fn spawn_auto_install(speech: Arc<Speech>, auto: bool) {
    if !auto {
        return;
    }
    let marker = speech.layout.root().join(".auto");
    let done: Vec<String> = std::fs::read_to_string(&marker)
        .unwrap_or_default()
        .split([',', '\n'])
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect();
    let installed = speech.languages();
    let langs: Vec<String> = computer_languages(&speech.catalog)
        .into_iter()
        .filter(|l| !done.contains(l) && !installed.contains(l))
        .collect();
    if langs.is_empty() {
        return;
    }
    tokio::spawn(async move {
        let label = langs.join(",");
        tracing::info!(langs = %label, "installing speech for this computer's languages");
        let last = Mutex::new(0u64);
        let result = speech
            .install(&langs, &|p| {
                let done = p["done"].as_u64().unwrap_or(0);
                let mut last = last.lock().unwrap();
                if done >= *last + 100_000_000 {
                    *last = done;
                    tracing::info!(lang = %p["lang"], done, total = %p["total"], "speech download");
                }
            })
            .await;
        match result {
            Ok(()) => {
                let mut all = done;
                all.extend(langs);
                let _ = std::fs::create_dir_all(speech.layout.root());
                let _ = std::fs::write(&marker, all.join(","));
                tracing::info!(langs = %label, "speech installed");
            }
            Err(e) => tracing::warn!(
                langs = %label,
                "speech install failed (tries again at the next start): {e}"
            ),
        }
    });
}

/// A test plays the speech program, as `run::scripted` plays agents.
#[cfg(test)]
impl Speech {
    /// Language `lang` counts as installed here (its models' marks, none of
    /// their files), and the caller is the speech program: what webacp asks
    /// of it, line by line. It answers with [`Speech::program_says`].
    pub async fn played(&self, lang: &str) -> mpsc::UnboundedReceiver<String> {
        let language = &self.catalog.languages[lang];
        for id in [&language.stt, &language.tts] {
            std::fs::create_dir_all(self.layout.model_dir(id)).unwrap();
            self.layout
                .mark_installed(id, &self.catalog.models[id])
                .unwrap();
        }
        let (tx, rx) = mpsc::unbounded_channel();
        *self.worker.lock().await = Some(tx);
        rx
    }

    /// The speech program says `event`.
    pub fn program_says(&self, event: Event) {
        self.dispatch(event);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn speech_download_resumes_after_a_proxy_drops_the_connection() {
        use tokio::net::TcpListener;
        let proxy = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
        let url = "http://127.0.0.1:1/model";
        let address = format!("http://{}", proxy.local_addr().unwrap());
        let serve = async {
            for resumed in [false, true] {
                let (mut socket, _) = proxy.accept().await.unwrap();
                let mut lines = BufReader::new(&mut socket).lines();
                let first = lines.next_line().await.unwrap().unwrap();
                assert_eq!(first, format!("GET {url} HTTP/1.1"));
                let mut range = None;
                while let Some(line) = lines.next_line().await.unwrap() {
                    if line.is_empty() {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':')
                        && name.eq_ignore_ascii_case("range")
                    {
                        range = Some(value.trim().to_string());
                    }
                }
                let reply = if resumed {
                    assert_eq!(range.as_deref(), Some("bytes=3-"));
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 3-5/6\r\nContent-Length: 3\r\n\r\ndef"
                } else {
                    // Close halfway through a six-byte response.
                    "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nabc"
                };
                socket.write_all(reply.as_bytes()).await.unwrap();
            }
            Ok::<(), String>(())
        };
        let dir = std::env::temp_dir().join(format!("webacp-speech-{}", getrandom::u64().unwrap()));
        std::fs::create_dir(&dir).unwrap();
        let dest = dir.join("model.part");
        // Ignore curlrc and any environment proxy. Both the URL and the
        // proxy are loopback, so this cannot contact an external server.
        assert!(CURL_OPTIONS.contains(&"--http1.1"));
        let mut cmd = tokio::process::Command::new(CURL);
        cmd.args(["-q", "--noproxy", "", "--proxy", &address])
            .stderr(std::process::Stdio::null());
        let result = tokio::time::timeout(Duration::from_secs(12), async {
            tokio::try_join!(serve, download(cmd, url, &dest, true))
        })
        .await;
        let bytes = std::fs::read(&dest);
        std::fs::remove_dir_all(dir).unwrap();
        result.unwrap().unwrap();
        assert_eq!(bytes.unwrap(), b"abcdef");
    }

    fn scripted() -> (Arc<Speech>, mpsc::UnboundedReceiver<String>) {
        let speech = Speech::new(
            Path::new(""),
            SpeechConfig {
                lang: Some("en".into()),
                ..Default::default()
            },
        );
        let (tx, rx) = mpsc::unbounded_channel();
        *speech.worker.try_lock().unwrap() = Some(tx);
        (speech, rx)
    }

    #[tokio::test]
    async fn cancelled_recognition_releases_its_waiter() {
        let (speech, mut rx) = scripted();
        tokio::select! {
            request = rx.recv() => assert!(request.is_some()),
            result = speech.recognize("wav", "test".into(), None) => panic!("{result:?}"),
        }
        assert!(speech.waiting.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn empty_or_failed_second_recognition_preserves_the_first_words() {
        let languages = ["en".into(), "zh".into()];
        for fail in [false, true] {
            let (speech, mut rx) = scripted();
            let result = speech.transcribe_with("wav", None, &languages);
            tokio::pin!(result);
            for second in [false, true] {
                let line = tokio::select! {
                    request = rx.recv() => request.unwrap(),
                    early = &mut result => panic!("unexpected result {early:?}"),
                };
                let Request::Transcribe { id, .. } = serde_json::from_str(&line).unwrap() else {
                    panic!("expected transcription");
                };
                speech.program_says(if second && fail {
                    Event::Error {
                        id: Some(id),
                        stream: None,
                        message: "failed".into(),
                    }
                } else {
                    Event::Transcript {
                        id,
                        text: if second { " " } else { "hello" }.into(),
                        lang: Some("en".into()),
                        sound: (!second).then(|| "Speech".into()),
                    }
                });
            }
            assert_eq!(
                result.await,
                Ok(Words {
                    text: "hello".into(),
                    lang: Some("en".into()),
                    sound: Some("Speech".into()),
                })
            );
            assert!(speech.waiting.lock().unwrap().is_empty());
        }
    }
}
