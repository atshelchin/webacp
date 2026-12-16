//! What webacp keeps on this machine, in one folder: `WEBACP_HOME`, else
//! `$XDG_CONFIG_HOME/webacp` or `~/.config/webacp` (Unix), `%APPDATA%\webacp`
//! (Windows).
//!
//! - `device.key`: the device's Ed25519 secret key (base64url), created on
//!   first use, readable by the user only. The device id comes from it.
//! - `config.toml`: the relay and the shared folders.
//! - `pairings.json`: the web apps this device is paired with. The device
//!   is the authority on pairings: a browser not listed here is refused
//!   even if the relay lets it through.

use std::path::{Path, PathBuf};

use anyhow::Context as _;
use ed25519_dalek::{Signer as _, SigningKey};
use serde::{Deserialize, Serialize};
use webacp_proto::auth;

pub struct Home {
    dir: PathBuf,
}

impl Home {
    pub fn locate() -> anyhow::Result<Home> {
        let dir = if let Some(dir) = std::env::var_os("WEBACP_HOME") {
            PathBuf::from(dir)
        } else if cfg!(windows) {
            PathBuf::from(std::env::var_os("APPDATA").context("APPDATA is not set")?).join("webacp")
        } else if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME").filter(|v| !v.is_empty()) {
            PathBuf::from(xdg).join("webacp")
        } else {
            PathBuf::from(std::env::var_os("HOME").context("HOME is not set")?)
                .join(".config/webacp")
        };
        Ok(Home { dir })
    }

    /// A home at `dir` (tests).
    #[cfg(test)]
    pub fn at(dir: PathBuf) -> Home {
        Home { dir }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Where large data lives (speech models): the XDG data dir on Unix,
    /// `%LOCALAPPDATA%` on Windows, or under `WEBACP_HOME`/data.
    pub fn data_dir(&self) -> PathBuf {
        if let Some(home) = std::env::var_os("WEBACP_HOME") {
            return PathBuf::from(home).join("data");
        }
        if cfg!(windows) {
            if let Some(local) = std::env::var_os("LOCALAPPDATA") {
                return PathBuf::from(local).join("webacp");
            }
        } else {
            if let Some(xdg) = std::env::var_os("XDG_DATA_HOME").filter(|v| !v.is_empty()) {
                return PathBuf::from(xdg).join("webacp");
            }
            if let Some(home) = std::env::var_os("HOME") {
                return PathBuf::from(home).join(".local/share/webacp");
            }
        }
        self.dir.join("data")
    }

    fn ensure_dir(&self) -> anyhow::Result<()> {
        std::fs::create_dir_all(&self.dir)
            .with_context(|| format!("creating {}", self.dir.display()))
    }

    /// The device key, created on first use.
    pub fn identity(&self) -> anyhow::Result<Identity> {
        let path = self.dir.join("device.key");
        if let Ok(text) = std::fs::read_to_string(&path) {
            let seed = auth::unb64(text.trim())
                .and_then(|b| <[u8; 32]>::try_from(b).ok())
                .with_context(|| format!("{} is not a webacp device key", path.display()))?;
            return Ok(Identity::new(SigningKey::from_bytes(&seed)));
        }
        self.ensure_dir()?;
        let mut seed = [0u8; 32];
        getrandom::fill(&mut seed).map_err(|e| anyhow::anyhow!("no randomness: {e}"))?;
        // Use create_new so concurrent first runs never overwrite each other's device key.
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        match opts.open(&path) {
            Ok(mut file) => {
                use std::io::Write as _;
                file.write_all(auth::b64(&seed).as_bytes())
                    .with_context(|| format!("writing {}", path.display()))?;
                Ok(Identity::new(SigningKey::from_bytes(&seed)))
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                let text = std::fs::read_to_string(&path)
                    .with_context(|| format!("reading {}", path.display()))?;
                let seed = auth::unb64(text.trim())
                    .and_then(|b| <[u8; 32]>::try_from(b).ok())
                    .with_context(|| format!("{} is not a webacp device key", path.display()))?;
                Ok(Identity::new(SigningKey::from_bytes(&seed)))
            }
            Err(e) => Err(e).with_context(|| format!("creating {}", path.display())),
        }
    }

    pub fn config(&self) -> anyhow::Result<Config> {
        let path = self.dir.join("config.toml");
        match std::fs::read_to_string(&path) {
            Ok(text) => {
                toml::from_str(&text).with_context(|| format!("reading {}", path.display()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
            Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
        }
    }

    pub fn save_config(&self, config: &Config) -> anyhow::Result<()> {
        self.ensure_dir()?;
        let text = format!(
            "# webacp settings. `webacp pair` and `webacp up --root` update this file.\n{}",
            toml::to_string(config)?
        );
        crate::paths::replace(&self.dir.join("config.toml"), text.as_bytes())?;
        Ok(())
    }

    pub fn pairings(&self) -> anyhow::Result<Vec<Pairing>> {
        let path = self.dir.join("pairings.json");
        match std::fs::read_to_string(&path) {
            Ok(text) => {
                serde_json::from_str(&text).with_context(|| format!("reading {}", path.display()))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(e) => Err(e).with_context(|| format!("reading {}", path.display())),
        }
    }

    /// Write `name` in the home folder, readable by the user only.
    pub fn write_private_file(&self, name: &str, text: &str) -> anyhow::Result<()> {
        self.ensure_dir()?;
        write_private(&self.dir.join(name), text)
    }

    /// As [`Home::write_private_file`], whole or not at all: written beside
    /// it, then moved into its place.
    pub fn replace_private_file(&self, name: &str, text: &str) -> anyhow::Result<()> {
        self.ensure_dir()?;
        let target = self.dir.join(name);
        crate::paths::replace_with(&target, text.as_bytes(), private_options())
            .with_context(|| format!("writing {}", target.display()))
    }

    /// A stable lock file beside the files replaced during an edit. The
    /// handle releases the lock when dropped. Keep it out of async waits.
    pub(super) fn lock_file(&self, name: &str) -> anyhow::Result<std::fs::File> {
        self.ensure_dir()?;
        let file = private_options()
            .read(true)
            .create(true)
            .truncate(false)
            .open(self.dir.join(name))?;
        file.lock()?;
        Ok(file)
    }

    /// Serialize read-modify-write across the service and CLI. Atomic rename alone
    /// would allow a concurrent encryption note to restore a revoked pairing.
    pub fn edit_pairings<T>(
        &self,
        edit: impl FnOnce(&mut Vec<Pairing>) -> (T, bool),
    ) -> anyhow::Result<T> {
        let _lock = self.lock_file(".pairings.lock")?;
        let mut pairings = self.pairings()?;
        let (result, changed) = edit(&mut pairings);
        if changed {
            self.save_pairings(&pairings)?;
        }
        Ok(result)
    }

    /// Note that the page with `key` encrypted end to end
    /// ([`Pairing::encrypted`]). `true` when that is new.
    pub fn note_encrypted(&self, key: &str) -> anyhow::Result<bool> {
        self.edit_pairings(|pairings| {
            let Some(pairing) = pairings.iter_mut().find(|p| p.key == key && !p.encrypted) else {
                return (false, false);
            };
            pairing.encrypted = true;
            (true, true)
        })
    }

    pub fn save_pairings(&self, pairings: &[Pairing]) -> anyhow::Result<()> {
        self.replace_private_file("pairings.json", &serde_json::to_string_pretty(pairings)?)
    }
}

/// Create files only the user can read (Unix: 0600, set before writing).
fn private_options() -> std::fs::OpenOptions {
    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options
}

fn write_private(path: &Path, text: &str) -> anyhow::Result<()> {
    use std::io::Write as _;
    let mut file = private_options()
        .create(true)
        .truncate(true)
        .open(path)
        .with_context(|| format!("writing {}", path.display()))?;
    file.write_all(text.as_bytes())?;
    Ok(())
}

/// What makes folders only the user can reach: on Unix 0700 from the
/// moment they exist.
pub fn private_dir_builder() -> std::fs::DirBuilder {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt as _;
        let mut builder = std::fs::DirBuilder::new();
        builder.mode(0o700);
        builder
    }
    #[cfg(not(unix))]
    std::fs::DirBuilder::new()
}

/// Make the folder `path` (its parents as usual), readable by the user
/// only: on Unix 0700 from the moment it exists. One already there is used
/// only if it is a real folder of this user (not a link, nothing another
/// user made), and is made private if it was not. On Windows a folder under
/// the user's own profile is theirs already.
pub fn private_dir(path: &Path) -> anyhow::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("creating {}", parent.display()))?;
    }
    match private_dir_builder().create(path) {
        Ok(()) => return Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e).with_context(|| format!("creating {}", path.display())),
    }
    let meta = std::fs::symlink_metadata(path)?;
    if !meta.is_dir() {
        anyhow::bail!("{} is not a folder", path.display());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
        // SAFETY: geteuid has no preconditions and cannot fail.
        if meta.uid() != unsafe { libc::geteuid() } {
            anyhow::bail!("{} belongs to another user", path.display());
        }
        if meta.mode() & 0o077 != 0 {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    Ok(())
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Config {
    /// The relay's WebSocket address, e.g. `wss://relay.example.com`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay: Option<String>,
    /// Folders web apps may open sessions in.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roots: Vec<PathBuf>,
    /// Agent processes run at once, at most (default 4; `0` = no limit).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_agents: Option<usize>,
    /// Minutes an agent is kept after its page went away (a reload, a closed
    /// tab), for the page to come back (default 120; 1 to 1440).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub park_minutes: Option<u64>,
    /// Agents kept that way at most; the oldest goes first (default 8; 1 to 64).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_parked: Option<usize>,
    /// Take pages that do not encrypt end to end. For developing a page
    /// on this computer only: the relay can read such a page's messages and
    /// write its own as that page. Off by default; `webacp up` warns while
    /// it is on (`docs/PROTOCOL.md` §2.5).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub allow_unencrypted_pages: bool,
    /// The setting of 0.10.4 and earlier, when encryption was optional.
    /// Encryption is required now: `true` changes nothing, `false` no
    /// longer turns it off (`allow_unencrypted_pages` does). Read, never
    /// written back.
    #[serde(default, skip_serializing)]
    pub require_e2e: Option<bool>,
    /// `false`: do not update by itself (`webacp update` still does).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_update: Option<bool>,
    /// Pages may not add shared folders (`_webacp/roots/add`).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lock_roots: bool,
    /// Agents to add to (or replace in) the built-in list.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agents: Vec<crate::agents::CustomAgent>,
    /// Where each app's own folder goes (default `~/webacp-apps`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub apps_dir: Option<PathBuf>,
    /// Keeping each app's memory (`[memory]`).
    #[serde(default, skip_serializing_if = "crate::device::home::memory_default")]
    pub memory: crate::workspace::memory::MemoryConfig,
    /// The pages that may install agents, sign them in, set their keys and
    /// restart webacp (§16); default: the official console.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub manage_origins: Vec<String>,
    /// Which sub3 accounts sign in with (`[account]`; default sub3.dev).
    #[serde(default, skip_serializing_if = "crate::device::home::account_default")]
    pub account: crate::device::account::AccountConfig,
    /// Speech on this computer (`[speech]`, DESIGN.md §18).
    #[serde(default, skip_serializing_if = "crate::device::home::speech_default")]
    pub speech: crate::speech::SpeechConfig,
    /// Apps' scheduled tasks (`[tasks]`, DESIGN.md §19).
    #[serde(default, skip_serializing_if = "crate::device::home::tasks_default")]
    pub tasks: crate::workspace::tasks::TasksConfig,
    /// Web Push from this computer (`[push]`, DESIGN.md §19).
    #[serde(default, skip_serializing_if = "crate::device::home::push_default")]
    pub push: crate::pages::push::PushConfig,
}

fn tasks_default(tasks: &crate::workspace::tasks::TasksConfig) -> bool {
    *tasks == crate::workspace::tasks::TasksConfig::default()
}

fn push_default(push: &crate::pages::push::PushConfig) -> bool {
    *push == crate::pages::push::PushConfig::default()
}

fn speech_default(speech: &crate::speech::SpeechConfig) -> bool {
    *speech == crate::speech::SpeechConfig::default()
}

fn account_default(account: &crate::device::account::AccountConfig) -> bool {
    *account == crate::device::account::AccountConfig::default()
}

fn memory_default(memory: &crate::workspace::memory::MemoryConfig) -> bool {
    *memory == crate::workspace::memory::MemoryConfig::default()
}

/// The user's home folder.
pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

/// A web app this device is paired with.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pairing {
    /// The page's (or program's) public key (base64url).
    pub key: String,
    /// The page's origin; none for a program (an app's server).
    #[serde(default)]
    pub origin: Option<String>,
    #[serde(default)]
    pub name: String,
    /// Unix ms.
    pub created: u64,
    /// The page encrypted end to end with this key once: from then on the
    /// device takes it only encrypted (trust on first use, `docs/PROTOCOL.md`
    /// §2.5), so a relay that knows the key cannot speak for it in the clear.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub encrypted: bool,
}

pub struct Identity {
    key: SigningKey,
    pub device: String,
    pub public: String,
}

impl Identity {
    fn new(key: SigningKey) -> Identity {
        let public_bytes = key.verifying_key().to_bytes();
        Identity {
            device: auth::device_id(&public_bytes),
            public: auth::b64(&public_bytes),
            key,
        }
    }

    /// Sign `message`; base64url.
    pub fn sign(&self, message: &str) -> String {
        auth::b64(&self.key.sign(message.as_bytes()).to_bytes())
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `ws://…` → `http://…`, `wss://…` → `https://…`, without a trailing `/`.
pub fn http_base(relay: &str) -> String {
    let relay = relay.trim_end_matches('/');
    if let Some(rest) = relay.strip_prefix("wss://") {
        format!("https://{rest}")
    } else if let Some(rest) = relay.strip_prefix("ws://") {
        format!("http://{rest}")
    } else {
        relay.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_home(name: &str) -> Home {
        let dir = std::env::temp_dir().join(format!("webacp-home-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        Home { dir }
    }

    #[test]
    fn the_key_is_created_once_and_private() {
        let home = temp_home("key");
        let first = home.identity().unwrap();
        let again = home.identity().unwrap();
        assert_eq!(first.device, again.device);
        assert!(webacp_proto::valid_device_id(&first.device));
        let message = auth::device_connect_text(&first.device, 5);
        assert!(auth::verify_device(
            &first.device,
            &first.public,
            &message,
            &first.sign(&message)
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(home.dir().join("device.key"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        std::fs::remove_dir_all(home.dir()).unwrap();
    }

    /// Encryption is required unless the owner says otherwise, by a setting
    /// whose name says what it does; the old `require_e2e = false` does not
    /// turn it off, and is not written back.
    #[test]
    fn every_page_must_encrypt_unless_the_owner_allows_it_for_development() {
        let read = |text: &str| toml::from_str::<Config>(text).unwrap();
        let default = read("");
        assert!(!default.allow_unencrypted_pages);
        assert!(crate::commands::up::encryption_warnings(&default).is_empty());
        let old = read("require_e2e = false\n");
        assert!(
            !old.allow_unencrypted_pages,
            "the old setting turns nothing off"
        );
        let warned = crate::commands::up::encryption_warnings(&old);
        assert!(
            warned[0].contains("no longer turns encryption off"),
            "{warned:?}"
        );
        assert!(!toml::to_string(&old).unwrap().contains("require_e2e"));
        assert!(crate::commands::up::encryption_warnings(&read("require_e2e = true\n")).is_empty());
        let dev = read("allow_unencrypted_pages = true\n");
        assert!(dev.allow_unencrypted_pages);
        let warned = crate::commands::up::encryption_warnings(&dev);
        assert!(warned[0].contains("relay can read them"), "{warned:?}");
        assert!(
            toml::to_string(&dev)
                .unwrap()
                .contains("allow_unencrypted_pages = true")
        );
    }

    #[test]
    fn concurrent_private_replacements_leave_one_complete_private_file() {
        let home = temp_home("private-replace");
        let start = std::sync::Barrier::new(2);
        let versions = ["a".repeat(128_000), "b".repeat(65_000)];
        std::thread::scope(|scope| {
            for text in &versions {
                scope.spawn(|| {
                    start.wait();
                    home.replace_private_file("shared", text).unwrap();
                });
            }
        });
        let path = home.dir().join("shared");
        assert!(versions.contains(&std::fs::read_to_string(&path).unwrap()));
        assert_eq!(home.dir().read_dir().unwrap().count(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            assert_eq!(path.metadata().unwrap().permissions().mode() & 0o777, 0o600);
        }
        std::fs::remove_dir_all(home.dir()).unwrap();
    }

    #[test]
    fn concurrent_pairing_edits_keep_both_updates() {
        let home = temp_home("pairing-edits");
        let start = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            for key in ["first", "second"] {
                let (home, start) = (&home, &start);
                scope.spawn(move || {
                    start.wait();
                    home.edit_pairings(|pairings| {
                        pairings.push(Pairing {
                            key: key.into(),
                            origin: None,
                            name: key.into(),
                            created: 1,
                            encrypted: false,
                        });
                        ((), true)
                    })
                    .unwrap();
                });
            }
        });
        assert_eq!(home.pairings().unwrap().len(), 2);
        std::fs::remove_dir_all(home.dir()).unwrap();
    }

    #[test]
    fn config_and_pairings_round_trip() {
        let home = temp_home("config");
        assert!(home.config().unwrap().relay.is_none());
        assert!(home.pairings().unwrap().is_empty());
        home.save_config(&Config {
            relay: Some("wss://r.example".into()),
            roots: vec!["/tmp".into()],
            ..Config::default()
        })
        .unwrap();
        assert_eq!(
            home.config().unwrap().relay.as_deref(),
            Some("wss://r.example")
        );
        // Sections nobody set are not written into the file.
        let written = std::fs::read_to_string(home.dir().join("config.toml")).unwrap();
        assert!(!written.contains("[tasks]") && !written.contains("[push]"));
        std::fs::write(
            home.dir().join("config.toml"),
            "[tasks]\nenabled = false\n[push]\nhosts = [\"push.example.com\"]\n",
        )
        .unwrap();
        let read = home.config().unwrap();
        assert_eq!(read.tasks.enabled, Some(false));
        assert_eq!(read.push.hosts, ["push.example.com"]);
        home.save_config(&read).unwrap();
        let written = std::fs::read_to_string(home.dir().join("config.toml")).unwrap();
        assert!(written.contains("[tasks]") && written.contains("[push]"));
        let pairing = Pairing {
            key: "k".into(),
            origin: Some("https://a.example".into()),
            name: "A".into(),
            created: 1,
            encrypted: false,
        };
        home.save_pairings(std::slice::from_ref(&pairing)).unwrap();
        assert_eq!(
            home.pairings().unwrap()[0].origin.as_deref(),
            Some("https://a.example")
        );
        // Files from before programs could pair (origin a plain string) still load.
        std::fs::write(
            home.dir().join("pairings.json"),
            r#"[{"key":"k","origin":"https://b.example","created":2}]"#,
        )
        .unwrap();
        assert_eq!(
            home.pairings().unwrap()[0].origin.as_deref(),
            Some("https://b.example")
        );
        std::fs::remove_dir_all(home.dir()).unwrap();
    }

    #[test]
    fn park_settings_are_read_and_left_out_when_unset() {
        let config: Config =
            toml::from_str("max_agents = 4\npark_minutes = 30\nmax_parked = 3\n").unwrap();
        assert_eq!(
            (config.park_minutes, config.max_parked),
            (Some(30), Some(3))
        );
        let config: Config = toml::from_str("max_agents = 4\n").unwrap();
        assert_eq!((config.park_minutes, config.max_parked), (None, None));
        let text = toml::to_string(&config).unwrap();
        assert!(
            !text.contains("park_minutes") && !text.contains("max_parked"),
            "{text}"
        );
    }

    #[test]
    fn http_bases() {
        assert_eq!(http_base("wss://r.example/"), "https://r.example");
        assert_eq!(http_base("ws://127.0.0.1:8787"), "http://127.0.0.1:8787");
    }
}
