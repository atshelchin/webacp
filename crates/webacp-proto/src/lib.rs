//! The wire format between the webacp device client and the relay
//! (`docs/DESIGN.md` §7).
//!
//! Device ↔ relay: one WebSocket text frame is `<channel>\n<payload>`. The
//! relay routes on the channel number alone and never parses the payload.
//! Channel [`CONTROL`] carries [`Control`] messages as JSON; every other
//! channel carries one ACP JSON-RPC message, byte for byte.
//!
//! Relay ↔ browser: frames are bare payloads (one browser socket is one
//! channel). The relay tells the browser about the device with a JSON-RPC
//! notification, [`status_notification`], which cannot be confused with an
//! ACP message because its method starts with `_webacp/`.

use serde::{Deserialize, Serialize};

pub mod auth;
pub mod codes;

/// The channel of control messages between the device and the relay.
pub const CONTROL: u32 = 0;

/// The largest WebSocket message Cloudflare accepts (32 MiB); a bigger one
/// closes the socket that sent it. Frames are kept below this, with room
/// for the channel prefix.
pub const MAX_MESSAGE: usize = 32 * 1024 * 1024;
/// The largest payload a frame may carry.
pub const MAX_PAYLOAD: usize = MAX_MESSAGE - 16;

/// Encode one device ↔ relay frame.
#[must_use]
pub fn encode(channel: u32, payload: &str) -> String {
    let mut frame = String::with_capacity(payload.len() + 11);
    frame.push_str(&channel.to_string());
    frame.push('\n');
    frame.push_str(payload);
    frame
}

/// Split a device ↔ relay frame into its channel and payload. `None` when
/// the frame has no newline or the prefix is not a channel number.
#[must_use]
pub fn decode(frame: &str) -> Option<(u32, &str)> {
    let (channel, payload) = frame.split_once('\n')?;
    if channel.is_empty() || channel.len() > 10 || !channel.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((channel.parse().ok()?, payload))
}

/// Messages on channel [`CONTROL`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum Control {
    /// Relay → device, first frame after the device connects: the browser
    /// channels that are open now. The device keeps the channels (and their
    /// agent processes) it still has for these and closes every other.
    Sync { channels: Vec<ChannelInfo> },
    /// Relay → device: a browser connected.
    Open(ChannelInfo),
    /// Relay → device: the browser of this channel went away.
    /// Device → relay: close that browser's socket.
    Close {
        channel: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
    },
}

/// One browser connection as the relay saw it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelInfo {
    pub channel: u32,
    /// The browser's `Origin` header. Browsers set it and pages cannot
    /// change it, so the device can show and check where a request came from.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,
    /// The browser's public key (base64url), which the relay checked
    /// against its record of the pairing; the device checks it against its
    /// own record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    /// Set when the page connected as a sub3 account instead of a pairing:
    /// the address the relay saw it signed in as (`docs/DESIGN.md` §14). The
    /// device does not take the relay's word for it: the page must show the
    /// owner's own signature before anything else.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
}

impl Control {
    /// This message as a frame on channel [`CONTROL`].
    #[must_use]
    pub fn frame(&self) -> String {
        encode(
            CONTROL,
            &serde_json::to_string(self).expect("control messages serialize"),
        )
    }
}

/// The method of the relay's device-status notification to browsers.
pub const STATUS_METHOD: &str = "_webacp/status";

/// The JSON-RPC notification the relay sends a browser when the device goes
/// online or offline (and once right after the browser connects).
#[must_use]
pub fn status_notification(device_online: bool) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "method": STATUS_METHOD,
        "params": { "device": if device_online { "online" } else { "offline" } },
    })
    .to_string()
}

/// The method of the relay's last message on a browser socket it closes.
pub const CLOSED_METHOD: &str = "_webacp/closed";

/// The notification the relay sends a browser right before closing its
/// socket. Pages should treat it as the end of the connection: a close
/// handshake on an idle hibernatable socket may never complete (seen with
/// local workerd), so the WebSocket `close` event cannot be relied on.
#[must_use]
pub fn closed_notification(code: u16, reason: &str) -> String {
    serde_json::json!({
        "jsonrpc": "2.0",
        "method": CLOSED_METHOD,
        "params": { "code": code, "reason": reason },
    })
    .to_string()
}

/// Whether a device id is acceptable as a Durable Object name and URL
/// parameter: 1–64 of `A–Z a–z 0–9 - _`.
#[must_use]
pub fn valid_device_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_round_trip() {
        let payload = "{\"jsonrpc\":\"2.0\",\"method\":\"x\",\"params\":{\"t\":\"a\\nb\"}}\n";
        let frame = encode(42, payload);
        assert_eq!(decode(&frame), Some((42, payload)));
        assert_eq!(decode("0\n"), Some((0, "")));
    }

    #[test]
    fn bad_frames() {
        for frame in [
            "",
            "12",
            "\n{}",
            "-1\n{}",
            "x\n{}",
            "99999999999\n{}",
            "4294967296\n{}",
        ] {
            assert_eq!(decode(frame), None, "{frame:?}");
        }
    }

    #[test]
    fn control_messages() {
        let open = Control::Open(ChannelInfo {
            channel: 7,
            origin: Some("https://a.example".into()),
            key: None,
            account: None,
        });
        let frame = open.frame();
        assert_eq!(
            frame,
            "0\n{\"type\":\"open\",\"channel\":7,\"origin\":\"https://a.example\"}"
        );
        let (channel, payload) = decode(&frame).unwrap();
        assert_eq!(channel, CONTROL);
        assert_eq!(serde_json::from_str::<Control>(payload).unwrap(), open);
        let close: Control = serde_json::from_str("{\"type\":\"close\",\"channel\":3}").unwrap();
        assert_eq!(
            close,
            Control::Close {
                channel: 3,
                reason: None
            }
        );
    }

    #[test]
    fn device_ids() {
        assert!(valid_device_id("dev-1_A"));
        assert!(!valid_device_id(""));
        assert!(!valid_device_id("a/b"));
        assert!(!valid_device_id(&"a".repeat(65)));
    }
}
