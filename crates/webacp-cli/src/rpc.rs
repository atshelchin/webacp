//! JSON-RPC 2.0 messages, made one way wherever the device speaks it: to
//! agents (ACP), to pages, to MCP clients. Each is a `Value`; `.to_string()`
//! gives the line to send.

use serde::Serialize;
use serde_json::{Value, json};

/// A request: `id` is answered with `result` or `error`.
pub fn request(id: impl Serialize, method: &str, params: Value) -> Value {
    // Parameters can carry entire attachments or audio frames. Move the
    // payload into the envelope, as for file results below.
    let mut message = json!({ "jsonrpc": "2.0", "id": id, "method": method });
    message["params"] = params;
    message
}

/// A notification: no `id`, no answer.
pub fn notification(method: &str, params: Value) -> Value {
    let mut message = bare_notification(method);
    message["params"] = params;
    message
}

/// A notification without parameters.
pub fn bare_notification(method: &str) -> Value {
    json!({ "jsonrpc": "2.0", "method": method })
}

/// The answer to request `id`.
pub fn result(id: impl Serialize, result: Value) -> Value {
    // Move potentially large file results into the envelope without cloning.
    let mut message = json!({ "jsonrpc": "2.0", "id": id });
    message["result"] = result;
    message
}

/// Request `id` refused: `code` (`webacp_proto::codes::rpc`) and a message
/// for people.
pub fn error(id: impl Serialize, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

/// The outcome of a `session/request_permission` nobody answered: the agent
/// takes it as "not allowed" and goes on.
pub fn cancelled_outcome() -> Value {
    json!({ "outcome": { "outcome": "cancelled" } })
}

/// The answer to the agent's `session/request_permission` `id` when nobody
/// answers it ([`cancelled_outcome`]).
pub fn cancelled_permission(id: impl Serialize) -> Value {
    result(id, cancelled_outcome())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn messages_are_as_written_by_hand() {
        assert_eq!(
            request(7, "session/prompt", json!({ "sessionId": "s" })),
            json!({ "jsonrpc": "2.0", "id": 7, "method": "session/prompt", "params": { "sessionId": "s" } })
        );
        assert_eq!(
            notification("session/cancel", json!({ "sessionId": "s" })),
            json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": { "sessionId": "s" } })
        );
        assert_eq!(
            bare_notification("notifications/tools/list_changed"),
            json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" })
        );
        assert_eq!(
            result("a", json!({ "ok": true })),
            json!({ "jsonrpc": "2.0", "id": "a", "result": { "ok": true } })
        );
        assert_eq!(
            error(Value::Null, -32601, "no"),
            json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32601, "message": "no" } })
        );
        assert_eq!(
            cancelled_permission(3),
            json!({ "jsonrpc": "2.0", "id": 3, "result": { "outcome": { "outcome": "cancelled" } } })
        );
    }
}
