//! Channels in this process, with agents the tests play (`run::scripted`):
//! what pages see on the wire.

use super::*;
use crate::agents::run::scripted;

pub const ORIGIN: &str = "https://a.example";

/// A device in a folder of its own: one shared folder, the app
/// folders, keys `k1`… paired for [`ORIGIN`], `other` for another site.
pub struct Device {
    pub cfg: Arc<Config>,
    pub base: PathBuf,
}

impl Device {
    pub fn new(name: &str) -> Device {
        Device::with_lot(name, crate::agents::run::Lot::new(None, None))
    }

    pub fn with_lot(name: &str, lot: crate::agents::run::Lot) -> Device {
        let base = std::env::temp_dir().join(format!("webacp-ch-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("root");
        std::fs::create_dir_all(&root).unwrap();
        let root = root.canonicalize().unwrap();
        let base = base.canonicalize().unwrap();
        let home = crate::device::home::Home::at(base.join("home"));
        let identity = home.identity().unwrap();
        let pair = |key: &str, origin: &str| crate::device::home::Pairing {
            key: key.into(),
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
            require_e2e: false,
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

    /// Pair one more browser key, for `origin`.
    pub fn pair(&self, key: &str, origin: &str) {
        let mut pairings = self.cfg.home.pairings().unwrap();
        pairings.push(crate::device::home::Pairing {
            key: key.into(),
            origin: Some(origin.into()),
            name: "A".into(),
            created: 1,
            encrypted: false,
        });
        self.cfg.home.save_pairings(&pairings).unwrap();
    }

    /// Forget browser key `key` and tell the channels.
    pub fn revoke(&self, key: &str) {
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

    /// A page of [`ORIGIN`] with browser key `key` connects as channel `channel`.
    pub fn connect(&self, channel: u32, key: &str) -> Page {
        let origin = if key == "other" {
            "https://b.example"
        } else {
            ORIGIN
        };
        self.connect_as(channel, key, origin, None)
    }

    /// A page of `origin` with browser key `key` connects as channel
    /// `channel`; `account`: as that sub3 account instead of a pairing.
    pub fn connect_as(&self, channel: u32, key: &str, origin: &str, account: Option<&str>) -> Page {
        let info = proto::ChannelInfo {
            channel,
            origin: Some(origin.into()),
            key: Some(key.into()),
            account: account.map(str::to_owned),
        };
        let (tx, rx) = mpsc::unbounded_channel();
        Page {
            channel,
            handle: Some(spawn(self.cfg.clone(), info, None, tx)),
            out: rx,
            next: 100,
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
        let mut page = self.connect_as(channel, &key, origin, account);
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

/// A page connected to the device: what it sends, what it receives.
pub struct Page {
    pub channel: u32,
    pub handle: Option<ChannelHandle>,
    pub out: mpsc::UnboundedReceiver<String>,
    pub next: u64,
}

impl Page {
    pub fn send(&self, message: Value) {
        self.handle
            .as_ref()
            .expect("connected")
            .send(&message.to_string());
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
        payload.to_string()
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
