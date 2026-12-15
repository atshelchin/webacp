//! The device's connection to the relay: one WebSocket, reconnected with
//! backoff. Channels (and their agent processes) outlive a dropped
//! connection: frames for the relay are queued meanwhile, and on reconnect
//! the relay's `sync` says which browsers are still there.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt as _, StreamExt as _};
use tokio::sync::mpsc;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use webacp_proto::{self as proto, ChannelInfo, Control, auth};

use crate::config::Config;
use crate::pages::channel::{self, ChannelHandle};

const PING_EVERY: Duration = Duration::from_secs(25);
const MAX_BACKOFF: Duration = Duration::from_secs(30);

/// The device's address at the relay, signed now (the signature is good
/// for a few minutes, so every attempt signs afresh).
fn signed_url(cfg: &Config) -> String {
    let ts = crate::device::home::now_ms();
    let sig = cfg
        .identity
        .sign(&auth::device_connect_text(&cfg.device, ts));
    format!(
        "{}/v1/device?id={}&pub={}&ts={ts}&sig={sig}",
        cfg.relay.trim_end_matches('/'),
        cfg.device,
        cfg.identity.public
    )
}

/// Whether the browser of `info` is paired with this device, from the
/// origin it was paired from. The device decides, whatever the relay let
/// through (`docs/DESIGN.md` §3.4).
///
/// A page that came in as an account (`info.account`) is let through to its
/// channel only when that is this device's owner; the channel then admits
/// nothing but the owner's signed permission for the page's key (§14).
///
/// A connection with neither an `Origin` nor an account whose key is not a
/// pairing may be a program key the owner made (`docs/PROTOCOL.md` §2.10):
/// its grant is returned, and the channel is the app of the grant's origin.
/// A program key is never let in with an `Origin` or as an account, whatever
/// the relay says.
pub fn authorized(
    home: &crate::device::home::Home,
    info: &ChannelInfo,
) -> Result<Option<crate::device::account::Grant>, &'static str> {
    let Some(key) = &info.key else {
        return Err("no browser key");
    };
    let pairings = home
        .pairings()
        .map_err(|_| "cannot read this device's pairings")?;
    match pairings.iter().find(|p| &p.key == key) {
        Some(p) if info.origin != p.origin => Err("the pairing belongs to another website"),
        Some(_) => Ok(None),
        None => match (&info.account, home.owner()) {
            (Some(account), Ok(Some(owner)))
                if *account == owner.owner && info.origin.is_some() =>
            {
                Ok(None)
            }
            (Some(_), Ok(Some(_))) => Err("this computer belongs to another account"),
            (Some(_), _) => Err("this computer is not signed in to an account"),
            (None, _) => match crate::device::account::program_grant(home, key) {
                Some(grant) if info.origin.is_none() => Ok(Some(grant)),
                _ => Err("this browser is not paired with the device"),
            },
        },
    }
}

pub async fn run(cfg: Arc<Config>) -> anyhow::Result<()> {
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<String>();
    let mut channels: HashMap<u32, ChannelHandle> = HashMap::new();
    let mut backoff = Duration::from_secs(1);
    loop {
        // The relay may send up to 32 MiB in one message; tungstenite's
        // default frame limit (16 MiB) would drop the whole connection.
        let config = WebSocketConfig::default()
            .max_message_size(Some(proto::MAX_MESSAGE * 2))
            .max_frame_size(Some(proto::MAX_MESSAGE * 2));
        let url = signed_url(&cfg);
        match tokio_tungstenite::connect_async_with_config(url.as_str(), Some(config), true).await {
            Ok((ws, _)) => {
                tracing::info!("connected to the relay");
                cfg.status.set_connected(true);
                backoff = Duration::from_secs(1);
                let ended = serve(ws, &cfg, &out_tx, &mut out_rx, &mut channels).await;
                cfg.status.set_connected(false);
                match ended {
                    Ok(()) => tracing::warn!("the relay closed the connection"),
                    Err(error) => tracing::warn!("lost the relay: {error}"),
                }
            }
            Err(error) => tracing::warn!("cannot reach the relay at {}: {error}", cfg.relay),
        }
        tracing::info!("reconnecting in {} s", backoff.as_secs());
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

async fn serve<S>(
    ws: tokio_tungstenite::WebSocketStream<S>,
    cfg: &Arc<Config>,
    out_tx: &mpsc::UnboundedSender<String>,
    out_rx: &mut mpsc::UnboundedReceiver<String>,
    channels: &mut HashMap<u32, ChannelHandle>,
) -> anyhow::Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut sink, mut stream) = ws.split();
    let mut ping = tokio::time::interval(PING_EVERY);
    loop {
        tokio::select! {
            message = stream.next() => match message {
                Some(Ok(Message::Text(text))) => on_frame(text.as_str(), cfg, out_tx, channels, &mut sink).await?,
                Some(Ok(Message::Close(_))) | None => return Ok(()),
                Some(Ok(_)) => {}
                Some(Err(error)) => return Err(error.into()),
            },
            Some(frame) = out_rx.recv() => sink.send(Message::Text(frame.into())).await?,
            _ = ping.tick() => sink.send(Message::Ping(Vec::new().into())).await?,
        }
    }
}

async fn on_frame<K>(
    frame: &str,
    cfg: &Arc<Config>,
    out_tx: &mpsc::UnboundedSender<String>,
    channels: &mut HashMap<u32, ChannelHandle>,
    sink: &mut K,
) -> anyhow::Result<()>
where
    K: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    let Some((channel, payload)) = proto::decode(frame) else {
        tracing::warn!("dropped a malformed frame from the relay");
        return Ok(());
    };
    if channel != proto::CONTROL {
        match channels.get(&channel) {
            Some(handle) if !handle.ended() => handle.send(payload),
            // Unknown, or ended on this device: its handle goes, and every
            // frame on it after that is refused.
            _ => {
                channels.remove(&channel);
                // The relay thinks this browser is here; tell it otherwise.
                let close = Control::Close {
                    channel,
                    reason: Some("unknown channel".into()),
                };
                sink.send(Message::Text(close.frame().into())).await?;
            }
        }
        return Ok(());
    }
    let open = |channels: &mut HashMap<u32, ChannelHandle>, info: ChannelInfo| {
        if channels
            .get(&info.channel)
            .is_some_and(|handle| !handle.ended())
        {
            return;
        }
        let program = match authorized(&cfg.home, &info) {
            Ok(program) => program,
            Err(reason) => {
                tracing::warn!(
                    channel = info.channel,
                    origin = info.origin.as_deref().unwrap_or("-"),
                    "refused a browser: {reason}"
                );
                let close = Control::Close {
                    channel: info.channel,
                    reason: Some(reason.into()),
                };
                let _ = out_tx.send(close.frame());
                return;
            }
        };
        channels.insert(
            info.channel,
            channel::spawn(cfg.clone(), info, program, out_tx.clone()),
        );
    };
    match serde_json::from_str::<Control>(payload) {
        Ok(Control::Sync { channels: live }) => {
            channels.retain(|id, _| live.iter().any(|info| info.channel == *id));
            for info in live {
                open(channels, info);
            }
        }
        Ok(Control::Open(info)) => open(channels, info),
        Ok(Control::Close { channel, .. }) => {
            channels.remove(&channel);
        }
        Err(error) => tracing::warn!("unknown control message from the relay: {error}"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::device::account::{Grant, Kind, Owner};
    use crate::device::home::{Home, Pairing, now_ms};

    fn home(name: &str) -> Home {
        let dir = std::env::temp_dir().join(format!("webacp-relay-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        Home::at(dir)
    }

    fn info(key: &str, origin: Option<&str>, account: Option<&str>) -> ChannelInfo {
        ChannelInfo {
            channel: 1,
            origin: origin.map(str::to_owned),
            key: Some(key.into()),
            account: account.map(str::to_owned),
        }
    }

    const OWNER: &str = "0x00000000000000000000000000000000000000ab";

    /// A channel that ended on this device (its encryption broke) takes
    /// nothing the relay sends on it after: its handle goes, the relay is
    /// told the channel is unknown.
    #[cfg(unix)]
    #[tokio::test]
    async fn frames_for_a_channel_that_ended_are_refused() {
        let device = crate::pages::channel::harness::Device::new("relay-ended");
        let (out_tx, _out_rx) = mpsc::unbounded_channel();
        let mut channels = HashMap::new();
        channels.insert(5, ChannelHandle::of_ended());
        let sent = std::sync::Mutex::new(Vec::new());
        let mut sink = Box::pin(futures_util::sink::unfold((), |(), message: Message| {
            sent.lock().unwrap().push(message);
            async { Ok::<_, tokio_tungstenite::tungstenite::Error>(()) }
        }));
        let frame = proto::encode(5, r#"{"jsonrpc":"2.0","id":1,"method":"_webacp/info"}"#);
        on_frame(&frame, &device.cfg, &out_tx, &mut channels, &mut sink)
            .await
            .unwrap();
        assert!(channels.is_empty(), "its handle is dropped");
        drop(sink);
        let sent = sent.into_inner().unwrap();
        let Some(Message::Text(close)) = sent.first() else {
            panic!("{sent:?}");
        };
        let (channel, payload) = proto::decode(close.as_str()).unwrap();
        assert_eq!(channel, proto::CONTROL);
        assert!(
            matches!(
                serde_json::from_str(payload),
                Ok(Control::Close { channel: 5, .. })
            ),
            "{payload}"
        );
    }

    #[test]
    fn programs_paired_by_code_are_as_before() {
        let home = home("paired");
        let key = "P".repeat(43);
        home.save_pairings(&[Pairing {
            key: key.clone(),
            origin: None,
            name: "billing".into(),
            created: 1,
            encrypted: false,
        }])
        .unwrap();
        assert_eq!(authorized(&home, &info(&key, None, None)), Ok(None));
        assert_eq!(
            authorized(&home, &info(&key, Some("https://a.example"), None)),
            Err("the pairing belongs to another website")
        );
        assert_eq!(
            authorized(&home, &info(&"Q".repeat(43), None, None)),
            Err("this browser is not paired with the device")
        );
    }

    #[test]
    fn program_keys_connect_only_as_programs() {
        let home = home("program");
        let key = "R".repeat(43);
        home.save_owner(Some(&Owner {
            owner: OWNER.into(),
            since: 0,
            sub3: String::new(),
            token: None,
        }))
        .unwrap();
        let grant = Grant {
            key: key.clone(),
            origin: "https://app.example".into(),
            owner: OWNER.into(),
            issued: now_ms() - 1000,
            expires: now_ms() + 60_000,
            label: String::new(),
            kind: Kind::Program,
            name: "bot".into(),
            first_used: 0,
            last_used: 0,
        };
        home.save_grants(std::slice::from_ref(&grant)).unwrap();
        // No Origin, no account: the program key, as the app of its origin.
        assert_eq!(
            authorized(&home, &info(&key, None, None)),
            Ok(Some(grant.clone()))
        );
        // With an Origin (a relay that lies, or a page using the key): no.
        assert!(authorized(&home, &info(&key, Some("https://app.example"), None)).is_err());
        // As an account without an Origin: no. (With one it reaches the
        // channel as an account's page, whose offer `admit` refuses: the key
        // is a program's.)
        assert!(authorized(&home, &info(&key, None, Some(OWNER))).is_err());
        // Expired, of another owner, revoked: no.
        home.save_grants(&[Grant {
            expires: now_ms() - 1,
            ..grant.clone()
        }])
        .unwrap();
        assert!(authorized(&home, &info(&key, None, None)).is_err());
        home.save_grants(&[Grant {
            owner: "0xcd".into(),
            ..grant.clone()
        }])
        .unwrap();
        assert!(authorized(&home, &info(&key, None, None)).is_err());
        home.save_grants(std::slice::from_ref(&grant)).unwrap();
        crate::device::account::revoke_key(&home, &key).unwrap();
        assert!(authorized(&home, &info(&key, None, None)).is_err());
        // A browser grant for that key never makes it a program.
        home.save_grants(&[Grant {
            kind: Kind::Browser,
            ..grant.clone()
        }])
        .unwrap();
        home.save_revoked(&crate::device::account::Revoked::default())
            .unwrap();
        assert!(authorized(&home, &info(&key, None, None)).is_err());
        // No owner: no.
        home.save_grants(std::slice::from_ref(&grant)).unwrap();
        home.save_owner(None).unwrap();
        assert!(authorized(&home, &info(&key, None, None)).is_err());
    }
}
