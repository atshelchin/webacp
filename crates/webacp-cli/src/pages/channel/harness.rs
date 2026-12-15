//! Channels in this process, with agents the tests play (`run::scripted`):
//! what pages see on the wire.

use super::*;
use crate::agents::run::scripted;

pub const ORIGIN: &str = "https://a.example";

/// The Ed25519 key a test page named `name` (`k1`, `other`…) signs with.
pub fn signer(name: &str) -> ed25519_dalek::SigningKey {
    use sha2::Digest as _;
    let seed: [u8; 32] = sha2::Sha256::digest(format!("harness page {name}")).into();
    ed25519_dalek::SigningKey::from_bytes(&seed)
}

/// The browser key of the test page named `name`; a key given as itself
/// (43 characters of base64url) stays as it is.
pub fn key(name: &str) -> String {
    if webacp_proto::auth::valid_key(name) {
        return name.to_string();
    }
    webacp_proto::auth::b64(&signer(name).verifying_key().to_bytes())
}

/// A device in a folder of its own: one shared folder, the app
/// folders, pages `k1`… paired for [`ORIGIN`], `other` for another site.
/// Like every device, it takes only pages that encrypt end to end: the
/// pages [`Device::connect`] opens do.
pub struct Device {
    pub cfg: Arc<Config>,
    pub base: PathBuf,
}

impl Device {
    pub fn new(name: &str) -> Device {
        Device::with_lot(name, crate::agents::run::Lot::new(None, None))
    }

    /// A device whose owner set `allow_unencrypted_pages` (for developing
    /// a page on this computer): pages in the clear are taken.
    pub fn allowing_plaintext(name: &str) -> Device {
        Device::build(name, crate::agents::run::Lot::new(None, None), false)
    }

    pub fn with_lot(name: &str, lot: crate::agents::run::Lot) -> Device {
        Device::build(name, lot, true)
    }

    fn build(name: &str, lot: crate::agents::run::Lot, require_e2e: bool) -> Device {
        let base = std::env::temp_dir().join(format!("webacp-ch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("root");
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let base = base.canonicalize().unwrap();
        let home = crate::device::home::Home::at(base.join("home"));
        let identity = home.identity().unwrap();
        let pair = |name: &str, origin: &str| crate::device::home::Pairing {
            key: key(name),
            origin: Some(origin.into()),
            name: "A".into(),
            created: 1,
            encrypted: false,
        };
        home.save_pairings(&[
            pair("k1", ORIGIN),
            pair("k2", ORIGIN),
            pair("k3", ORIGIN),
            pair("k4", ORIGIN),
            pair("other", "https://b.example"),
        ])
        .unwrap();
        let cfg = Arc::new(Config {
            relay: "wss://relay.invalid".into(),
            device: identity.device.clone(),
            name: "test".into(),
            identity,
            home,
            roots: std::sync::RwLock::new(vec![root.clone()]),
            lock_roots: false,
            env: crate::agents::shell_env::ShellEnv {
                path: std::env::var_os("PATH").unwrap_or_default(),
                extra: Vec::new(),
            },
            // Agents `<name>` and `<name>-2`, played by the test.
            agents: vec![
                Device::agent_spec(name),
                Device::agent_spec(&format!("{name}-2")),
            ],
            mcp: crate::agents::mcp::Hub::detached(),
            max_agents: 4,
            running: Arc::new(crate::agents::run::Running::new()),
            lot: Arc::new(lot),
            status: crate::device::status::Status::default(),
            require_e2e,
            auto_update: false,
            restart: tokio::sync::Notify::new(),
            apps_dir: base.join("apps"),
            memory: None,
            sub3: crate::device::account::Sub3::production(),
            revoked: tokio::sync::broadcast::channel(16).0,
            jobs: crate::admin::manage::Jobs::default(),
            // No language installed, in a folder of its own.
            speech: crate::speech::Speech::new(&base.join("data"), Default::default()),
            // Tasks on, in UTC; pushes go nowhere.
            tasks: crate::workspace::tasks::Tasks::new(&Default::default()),
            push: crate::pages::push::Push::fake(&[]).0,
            pages: Pages::default(),
        });
        Device { cfg, base }
    }

    /// Pair one more page (a name, or a key), for `origin`.
    pub fn pair(&self, name: &str, origin: &str) {
        let mut pairings = self.cfg.home.pairings().unwrap();
        pairings.push(crate::device::home::Pairing {
            key: key(name),
            origin: Some(origin.into()),
            name: "A".into(),
            created: 1,
            encrypted: false,
        });
        self.cfg.home.save_pairings(&pairings).unwrap();
    }

    /// Forget the page `name` (or key) and tell the channels.
    pub fn revoke(&self, name: &str) {
        let key = key(name);
        let mut pairings = self.cfg.home.pairings().unwrap();
        pairings.retain(|p| p.key != key);
        self.cfg.home.save_pairings(&pairings).unwrap();
        let _ = self.cfg.revoked.send(());
    }

    /// An agent this device knows, played by the test.
    fn agent_spec(id: &str) -> crate::agents::AgentSpec {
        let mut spec = crate::agents::builtin().remove(0);
        spec.id = id.into();
        spec.npm = None;
        spec
    }

    /// The page `name` of [`ORIGIN`] (`other`: of another site) connects as
    /// channel `channel` and agrees on end-to-end keys with the device.
    pub async fn connect(&self, channel: u32, name: &str) -> Page {
        let origin = if name == "other" {
            "https://b.example"
        } else {
            ORIGIN
        };
        self.connect_as(channel, name, origin, None).await
    }

    /// The page `name` of `origin` connects as channel `channel`, encrypting
    /// end to end; `account`: as that sub3 account instead of a pairing
    /// (whose grant the device already holds).
    pub async fn connect_as(
        &self,
        channel: u32,
        name: &str,
        origin: &str,
        account: Option<&str>,
    ) -> Page {
        use ed25519_dalek::Signer as _;
        let mut page = self.connect_plain(channel, name, origin, account);
        let x = crate::pages::e2e::tests::Page::new();
        let sig = webacp_proto::auth::b64(
            &signer(name)
                .sign(webacp_proto::auth::e2e_offer_text(&self.cfg.device, &x.public).as_bytes())
                .to_bytes(),
        );
        page.send(json!({ "jsonrpc": "2.0", "method": "_webacp/e2e/offer", "params": { "pub": x.public, "sig": sig } }));
        let accept = page.recv().await;
        assert_eq!(accept["method"], "_webacp/e2e/accept", "{accept}");
        page.session = Some(std::sync::Mutex::new(x.finish(&accept["params"])));
        page
    }

    /// The page `name` (or key) of `origin` connects as channel `channel`
    /// and sends in the clear: what a page of 0.10.4 did, or the relay
    /// with a key it knows.
    pub fn connect_plain(
        &self,
        channel: u32,
        name: &str,
        origin: &str,
        account: Option<&str>,
    ) -> Page {
        let info = proto::ChannelInfo {
            channel,
            origin: Some(origin.into()),
            key: Some(key(name)),
            account: account.map(str::to_owned),
        };
        let (tx, rx) = mpsc::unbounded_channel();
        Page {
            channel,
            handle: Some(spawn(self.cfg.clone(), info, None, tx)),
            out: rx,
            next: 100,
            session: None,
        }
    }

    /// A page of `origin` with a browser key of its own (from `seed`),
    /// paired unless it comes in as `account`, that agreed on end-to-end
    /// keys with the device.
    pub async fn sealed(
        &self,
        channel: u32,
        seed: u8,
        origin: &str,
        account: Option<&str>,
    ) -> Sealed {
        use ed25519_dalek::{Signer as _, SigningKey};
        use webacp_proto::auth;
        let browser = SigningKey::from_bytes(&[seed; 32]);
        let key = auth::b64(&browser.verifying_key().to_bytes());
        if account.is_none() {
            self.pair(&key, origin);
        }
        let mut page = self.connect_plain(channel, &key, origin, account);
        let x = crate::pages::e2e::tests::Page::new();
        let sig = auth::b64(
            &browser
                .sign(auth::e2e_offer_text(&self.cfg.device, &x.public).as_bytes())
                .to_bytes(),
        );
        page.send(json!({ "jsonrpc": "2.0", "method": "_webacp/e2e/offer", "params": { "pub": x.public, "sig": sig } }));
        let accept = page.recv().await;
        assert_eq!(accept["method"], "_webacp/e2e/accept", "{accept}");
        let session = x.finish(&accept["params"]);
        Sealed { page, session, key }
    }

    /// Replace the base folder with `<DIR>` and mask what changes from
    /// run to run (`seconds`, run ids).
    pub fn mask(&self, text: &str) -> String {
        let mut text = text.replace(&self.base.display().to_string(), "<DIR>");
        if let Ok(exe) = std::env::current_exe() {
            text = text.replace(&exe.display().to_string(), "<EXE>");
        }
        for key in ["\"seconds\":", "\"run\":", "\"parkedSeconds\":", "\"t\":"] {
            text = mask_number(&text, key);
        }
        text
    }
}

impl Drop for Device {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

fn mask_number(text: &str, key: &str) -> String {
    let mut out = String::new();
    let mut rest = text;
    while let Some(at) = rest.find(key) {
        let (head, tail) = rest.split_at(at + key.len());
        out.push_str(head);
        let digits = tail.bytes().take_while(u8::is_ascii_digit).count();
        if digits > 0 {
            out.push('_');
        }
        rest = &tail[digits..];
    }
    out.push_str(rest);
    out
}

/// A page that encrypts end to end.
pub struct Sealed {
    pub page: Page,
    pub session: crate::pages::e2e::Session,
    pub key: String,
}

impl Sealed {
    pub fn send(&mut self, message: Value) {
        let sealed = self.session.seal(&message.to_string());
        self.page.send(serde_json::from_str(&sealed).unwrap());
    }

    /// Send request `method` with a fresh id; the id.
    pub fn request(&mut self, method: &str, params: Value) -> u64 {
        self.page.next += 1;
        let id = self.page.next;
        self.send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        id
    }

    /// The next message, opened.
    pub async fn recv(&mut self) -> Value {
        let sealed = self.page.recv().await;
        assert_eq!(
            sealed["method"], "_webacp/e2e",
            "nothing in clear: {sealed}"
        );
        serde_json::from_str(&self.session.open(&sealed["params"]).unwrap()).unwrap()
    }

    /// The answer to request `id`, skipping what came before.
    pub async fn answer(&mut self, id: u64) -> Value {
        loop {
            let message = self.recv().await;
            if message.get("method").is_none() && message["id"] == id {
                return message;
            }
        }
    }
}

/// A page connected to the device: what it sends, what it receives. Once
/// it agreed on keys ([`Device::connect`]), every message is sealed on the
/// way out and opened on the way in, and nothing in the clear is taken.
pub struct Page {
    pub channel: u32,
    pub handle: Option<ChannelHandle>,
    pub out: mpsc::UnboundedReceiver<String>,
    pub next: u64,
    pub session: Option<std::sync::Mutex<crate::pages::e2e::Session>>,
}

impl Page {
    pub fn send(&self, message: Value) {
        let text = match &self.session {
            Some(session) => session.lock().unwrap().seal(&message.to_string()),
            None => message.to_string(),
        };
        self.handle.as_ref().expect("connected").send(&text);
    }

    /// Send request `method` with a fresh id; the id.
    pub fn request(&mut self, method: &str, params: Value) -> u64 {
        self.next += 1;
        self.send(json!({ "jsonrpc": "2.0", "id": self.next, "method": method, "params": params }));
        self.next
    }

    /// The next payload the page receives (within 5 s), as sent.
    pub async fn recv_raw(&mut self) -> String {
        let frame = tokio::time::timeout(Duration::from_secs(5), self.out.recv())
            .await
            .unwrap_or_else(|_| panic!("page {} got nothing in time", self.channel))
            .expect("channel open");
        let (channel, payload) = proto::decode(&frame).expect("a frame");
        assert_eq!(channel, self.channel, "{frame}");
        let Some(session) = &self.session else {
            return payload.to_string();
        };
        let sealed: Value = serde_json::from_str(payload).expect("JSON");
        assert_eq!(
            sealed["method"], "_webacp/e2e",
            "nothing in clear: {sealed}"
        );
        session
            .lock()
            .unwrap()
            .open(&sealed["params"])
            .expect("a frame that opens")
    }

    pub async fn recv(&mut self) -> Value {
        serde_json::from_str(&self.recv_raw().await).expect("JSON")
    }

    /// The answer to request `id`, skipping (and returning) what came before.
    pub async fn answer(&mut self, id: u64) -> (Value, Vec<Value>) {
        let mut before = Vec::new();
        loop {
            let message = self.recv().await;
            if message.get("method").is_none() && message["id"] == id {
                return (message, before);
            }
            before.push(message);
        }
    }

    /// The next notification `method`, skipping (and returning) what came before.
    pub async fn notice(&mut self, method: &str) -> (Value, Vec<Value>) {
        let mut before = Vec::new();
        loop {
            let message = self.recv().await;
            if message["method"] == method {
                return (message, before);
            }
            before.push(message);
        }
    }

    /// Nothing arrives within `ms`.
    pub async fn quiet(&mut self, ms: u64) -> bool {
        match tokio::time::timeout(Duration::from_millis(ms), self.out.recv()).await {
            Err(_) => true,
            Ok(Some(frame)) => panic!("page {} did not expect {frame}", self.channel),
            Ok(None) => true,
        }
    }

    /// The connection closes.
    pub fn close(&mut self) {
        self.handle = None;
    }
}

/// Start agent `agent` from `page` (`initialize`), answered; a session
/// `session` opened in the app folder; the agent's side.
pub async fn started(
    device: &Device,
    page: &mut Page,
    agent: &str,
    session: &str,
) -> scripted::Agent {
    let waiting = scripted::expect(agent);
    let id = page.request("_webacp/workspace", json!({}));
    let (workspace, _) = page.answer(id).await;
    let id = page.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {},
        "_meta": { "webacp": { "agent": agent } } }),
    );
    let mut played = tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .unwrap()
        .unwrap();
    let init = played.next().await;
    assert_eq!(init["method"], "initialize");
    played.say(json!({ "jsonrpc": "2.0", "id": init["id"], "result": { "protocolVersion": 1, "agentCapabilities": { "loadSession": true } } }));
    page.answer(id).await;
    let id = page.request(
        "session/new",
        json!({ "cwd": workspace["result"]["path"], "mcpServers": [] }),
    );
    let new = played.next().await;
    assert_eq!(new["method"], "session/new");
    played.say(
        json!({ "jsonrpc": "2.0", "id": new["id"], "result": { "sessionId": session,
        "modes": { "currentModeId": "default", "availableModes": [] } } }),
    );
    page.answer(id).await;
    let _ = device;
    played
}

/// [`started`], for a page that encrypts end to end.
pub async fn started_sealed(
    page: &mut Sealed,
    agent: &str,
    session: &str,
) -> crate::agents::run::scripted::Agent {
    let waiting = crate::agents::run::scripted::expect(agent);
    let id = page.request("_webacp/workspace", json!({}));
    let workspace = page.answer(id).await;
    let id = page.request(
        "initialize",
        json!({ "protocolVersion": 1, "clientCapabilities": {},
        "_meta": { "webacp": { "agent": agent } } }),
    );
    let mut played = tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .unwrap()
        .unwrap();
    let init = played.next().await;
    played.say(json!({ "jsonrpc": "2.0", "id": init["id"], "result": { "protocolVersion": 1, "agentCapabilities": { "loadSession": true } } }));
    page.answer(id).await;
    let id = page.request(
        "session/new",
        json!({ "cwd": workspace["result"]["path"], "mcpServers": [] }),
    );
    let new = played.next().await;
    played.say(json!({ "jsonrpc": "2.0", "id": new["id"], "result": { "sessionId": session } }));
    page.answer(id).await;
    played
}
