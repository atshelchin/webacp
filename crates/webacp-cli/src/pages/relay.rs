//! The device's connection to the relay: one WebSocket, reconnected with
//! backoff. Channels (and their agent processes) outlive a dropped
//! connection: frames for the relay are queued meanwhile, and on reconnect
//! the relay's `sync` says which browsers are still there.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt as _, StreamExt as _};
use tokio::sync::{mpsc, watch};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use webacp_proto::{self as proto, ChannelInfo, Control, auth};

use crate::config::Config;
use crate::device::home::Identity;
use crate::pages::channel::{self, ChannelHandle};
use crate::pages::uplink::Uplink;

const PING_EVERY: Duration = Duration::from_secs(25);
const MAX_BACKOFF: Duration = Duration::from_secs(30);

/// The device's address at the relay, signed now (the signature is good
/// for a few minutes, so every attempt signs afresh).
fn signed_url(link: &Link) -> String {
    let ts = crate::device::home::now_ms();
    let sig = link
        .identity
        .sign(&auth::device_connect_text(&link.device, ts));
    format!(
        "{}/v1/device?id={}&pub={}&ts={ts}&sig={sig}",
        link.relay.trim_end_matches('/'),
        link.device,
        link.identity.public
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

/// What connecting needs, known before the rest of the device is ready.
pub struct Link {
    pub relay: String,
    pub device: String,
    pub identity: Identity,
}

/// Stay connected to the relay. The first connection is made as soon as
/// `up` starts, while it reads the login shell's environment (a second or
/// more); what the relay sends waits in the socket until `ready` has the
/// device to serve it with.
pub async fn run(
    link: Link,
    mut ready: watch::Receiver<Option<Arc<Config>>>,
) -> anyhow::Result<()> {
    let (out_tx, out_rx) = mpsc::unbounded_channel::<String>();
    let mut out = Out {
        tx: out_tx,
        rx: Some(out_rx),
        uplink: None,
    };
    let mut channels: HashMap<u32, ChannelHandle> = HashMap::new();
    let mut backoff = Duration::from_secs(1);
    loop {
        // The relay may send up to 32 MiB in one message; tungstenite's
        // default frame limit (16 MiB) would drop the whole connection.
        let config = WebSocketConfig::default()
            .max_message_size(Some(proto::MAX_MESSAGE * 2))
            .max_frame_size(Some(proto::MAX_MESSAGE * 2));
        let url = signed_url(&link);
        match tokio_tungstenite::connect_async_with_config(url.as_str(), Some(config), true).await {
            Ok((ws, _)) => {
                let since = tokio::time::Instant::now();
                match serve(ws, &mut ready, &mut out, &mut channels).await {
                    Ok(()) => tracing::warn!("the relay closed the connection"),
                    Err(error) => tracing::warn!("lost the relay: {error}"),
                }
                if since.elapsed() >= PING_EVERY {
                    backoff = Duration::from_secs(1);
                }
            }
            Err(error) => tracing::warn!("cannot reach the relay at {}: {error}", link.relay),
        }
        let mut random = [0u8; 1];
        let _ = getrandom::fill(&mut random);
        let delay = backoff.mul_f64(0.8 + f64::from(random[0]) / 1275.0);
        tracing::info!("reconnecting in {} ms", delay.as_millis());
        tokio::time::sleep(delay).await;
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

/// Where channels send their frames for the relay: one queue, which the
/// uplink (once there is a device) sorts by page. It outlives connections:
/// what is sent while the relay is away goes out after reconnecting.
struct Out {
    tx: mpsc::UnboundedSender<String>,
    rx: Option<mpsc::UnboundedReceiver<String>>,
    uplink: Option<Arc<Uplink>>,
}

impl Out {
    /// The uplink, started the first time.
    fn uplink(&mut self, cfg: &Arc<Config>) -> Arc<Uplink> {
        let rx = &mut self.rx;
        self.uplink
            .get_or_insert_with(|| {
                let uplink = Uplink::new(cfg.lot.clone());
                let mut rx = rx.take().expect("taken once");
                let sorting = uplink.clone();
                // Counted as soon as a channel sends it, also while a large
                // frame is being written.
                tokio::spawn(async move {
                    while let Some(frame) = rx.recv().await {
                        sorting.push(frame);
                    }
                });
                uplink
            })
            .clone()
    }
}

async fn serve<S>(
    ws: tokio_tungstenite::WebSocketStream<S>,
    ready: &mut watch::Receiver<Option<Arc<Config>>>,
    out: &mut Out,
    channels: &mut HashMap<u32, ChannelHandle>,
) -> anyhow::Result<()>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin,
{
    let (mut sink, stream) = ws.split();
    let cfg = device(ready, &mut sink).await?;
    let uplink = out.uplink(&cfg);
    tracing::info!("connected to the relay");
    cfg.status.set_connected(true);
    let ended = tokio::select! {
        ended = read(stream, &cfg, &out.tx, &uplink, channels) => ended,
        ended = write(sink, &uplink) => ended,
    };
    cfg.status.set_connected(false);
    ended
}

/// The device, once `up` has it ready; the connection is kept alive
/// meanwhile.
async fn device<K>(
    ready: &mut watch::Receiver<Option<Arc<Config>>>,
    sink: &mut K,
) -> anyhow::Result<Arc<Config>>
where
    K: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    let mut ping = tokio::time::interval(PING_EVERY);
    loop {
        tokio::select! {
            cfg = ready.wait_for(Option::is_some) => {
                return Ok(cfg?.clone().expect("waited for it"));
            }
            _ = ping.tick() => sink.send(Message::Ping(Vec::new().into())).await?,
        }
    }
}

/// What the relay sends, until it closes the connection.
async fn read<S>(
    mut stream: S,
    cfg: &Arc<Config>,
    out_tx: &mpsc::UnboundedSender<String>,
    uplink: &Uplink,
    channels: &mut HashMap<u32, ChannelHandle>,
) -> anyhow::Result<()>
where
    S: futures_util::Stream<Item = Result<Message, tokio_tungstenite::tungstenite::Error>> + Unpin,
{
    loop {
        match stream.next().await {
            Some(Ok(Message::Text(text))) => on_frame(text.as_str(), cfg, out_tx, uplink, channels),
            Some(Ok(Message::Close(_))) | None => return Ok(()),
            Some(Ok(_)) => {}
            Some(Err(error)) => return Err(error.into()),
        }
    }
}

/// Write what waits in `uplink`, page by page in turn, and a ping now and
/// then. A frame counts as waiting for its page until it is written.
pub(crate) async fn write<K>(mut sink: K, uplink: &Uplink) -> anyhow::Result<()>
where
    K: futures_util::Sink<Message, Error = tokio_tungstenite::tungstenite::Error> + Unpin,
{
    let mut ping = tokio::time::interval(PING_EVERY);
    loop {
        tokio::select! {
            mut frame = uplink.next() => {
                sink.send(Message::Text(frame.take().into())).await?;
                drop(frame);
            }
            _ = ping.tick() => sink.send(Message::Ping(Vec::new().into())).await?,
        }
    }
}

fn on_frame(
    frame: &str,
    cfg: &Arc<Config>,
    out_tx: &mpsc::UnboundedSender<String>,
    uplink: &Uplink,
    channels: &mut HashMap<u32, ChannelHandle>,
) {
    let Some((channel, payload)) = proto::decode(frame) else {
        tracing::warn!("dropped a malformed frame from the relay");
        return;
    };
    if channel != proto::CONTROL {
        let reason = match channels.get(&channel) {
            Some(handle) if !handle.ended() => {
                if handle.send(payload) {
                    return;
                }
                tracing::warn!(channel, "page input queue full or closed");
                "page input queue full or closed"
            }
            _ => "unknown channel",
        };
        // Never continue a stream after dropping an encrypted frame.
        channels.remove(&channel);
        uplink.push(
            Control::Close {
                channel,
                reason: Some(reason.into()),
            }
            .frame(),
        );
        return;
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
        // A new page with this number: nothing still on its way is its.
        cfg.lot.forget_sending(info.channel);
        channels.insert(
            info.channel,
            channel::spawn(cfg.clone(), info, program, out_tx.clone()),
        );
    };
    let close = |channels: &mut HashMap<u32, ChannelHandle>, channel: u32| {
        channels.remove(&channel);
        cfg.lot.forget_sending(channel);
    };
    match serde_json::from_str::<Control>(payload) {
        Ok(Control::Sync { channels: live }) => {
            let gone: Vec<u32> = channels
                .keys()
                .filter(|id| !live.iter().any(|info| info.channel == **id))
                .copied()
                .collect();
            for channel in gone {
                close(channels, channel);
            }
            for info in live {
                open(channels, info);
            }
        }
        Ok(Control::Open(info)) => open(channels, info),
        Ok(Control::Close { channel, .. }) => close(channels, channel),
        Err(error) => tracing::warn!("unknown control message from the relay: {error}"),
    }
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
        let uplink = crate::pages::uplink::Uplink::new(device.cfg.lot.clone());
        let mut channels = HashMap::new();
        channels.insert(5, ChannelHandle::of_ended());
        let frame = proto::encode(5, r#"{"jsonrpc":"2.0","id":1,"method":"_webacp/info"}"#);
        on_frame(&frame, &device.cfg, &out_tx, &uplink, &mut channels);
        assert!(channels.is_empty(), "its handle is dropped");
        let close = tokio::time::timeout(std::time::Duration::from_secs(1), uplink.next())
            .await
            .expect("the relay is told")
            .take();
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
