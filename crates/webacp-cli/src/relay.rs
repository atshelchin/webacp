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

use crate::Config;
use crate::channel::{self, ChannelHandle};

const PING_EVERY: Duration = Duration::from_secs(25);
const MAX_BACKOFF: Duration = Duration::from_secs(30);

/// The device's address at the relay, signed now (the signature is good
/// for a few minutes, so every attempt signs afresh).
fn signed_url(cfg: &Config) -> String {
    let ts = crate::home::now_ms();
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
fn authorized(cfg: &Config, info: &ChannelInfo) -> Result<(), &'static str> {
    let Some(key) = &info.key else {
        return Err("no browser key");
    };
    let pairings = cfg
        .home
        .pairings()
        .map_err(|_| "cannot read this device's pairings")?;
    match pairings.iter().find(|p| &p.key == key) {
        Some(p) if info.origin != p.origin => Err("the pairing belongs to another website"),
        Some(_) => Ok(()),
        None => match (&info.account, cfg.home.owner()) {
            (Some(account), Ok(Some(owner)))
                if *account == owner.owner && info.origin.is_some() =>
            {
                Ok(())
            }
            (Some(_), Ok(Some(_))) => Err("this computer belongs to another account"),
            (Some(_), _) => Err("this computer is not signed in to an account"),
            (None, _) => Err("this browser is not paired with the device"),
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
            Some(handle) => handle.send(payload),
            None => {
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
        if channels.contains_key(&info.channel) {
            return;
        }
        if let Err(reason) = authorized(cfg, &info) {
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
        channels.insert(
            info.channel,
            channel::spawn(cfg.clone(), info, out_tx.clone()),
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
