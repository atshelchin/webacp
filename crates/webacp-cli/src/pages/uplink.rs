//! What the device sends the relay, waiting for the socket. Every page has
//! a queue of its own and the queues take turns, one frame each, so a page
//! with a lot to receive (or one large message) does not hold up the
//! others. What waits for a page is counted until the socket has taken it
//! (`Lot::sending`): it counts toward that page's backlog, so a page the
//! connection cannot keep up with is let go (`_webacp/detached`) instead of
//! piling up here without end.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;
use webacp_proto::{self as proto, Control};

use crate::agents::run::Lot;

pub struct Uplink {
    queues: Mutex<Queues>,
    /// Rung when a frame is queued.
    queued: Notify,
    lot: Arc<Lot>,
}

#[derive(Default)]
struct Queues {
    /// By channel; control messages that are about no page go under
    /// [`proto::CONTROL`].
    queues: HashMap<u32, VecDeque<Frame>>,
    /// The channels with frames waiting, in the order of their turns.
    turns: VecDeque<u32>,
}

/// One frame for the relay. Its bytes count as waiting for its page until it
/// is dropped: once written (or lost with the connection).
pub struct Frame {
    text: String,
    bytes: usize,
    waiting: Option<Arc<AtomicUsize>>,
}

impl Frame {
    /// The frame's text, to write.
    pub fn take(&mut self) -> String {
        std::mem::take(&mut self.text)
    }
}

impl Drop for Frame {
    fn drop(&mut self) {
        if let Some(waiting) = &self.waiting {
            waiting.fetch_sub(self.bytes, Ordering::SeqCst);
        }
    }
}

impl Uplink {
    pub fn new(lot: Arc<Lot>) -> Arc<Uplink> {
        Arc::new(Uplink {
            queues: Mutex::default(),
            queued: Notify::new(),
            lot,
        })
    }

    /// Queue `frame` behind the earlier frames of its page. Closing a page's
    /// socket waits behind what was sent to the page before it.
    pub fn push(&self, frame: String) {
        let (queue, waiting) = match proto::decode(&frame) {
            Some((proto::CONTROL, payload)) => match serde_json::from_str(payload) {
                Ok(Control::Close { channel, .. }) => (channel, None),
                _ => (proto::CONTROL, None),
            },
            Some((channel, _)) => {
                let waiting = self.lot.sending(channel);
                waiting.fetch_add(frame.len(), Ordering::SeqCst);
                (channel, Some(waiting))
            }
            None => (proto::CONTROL, None),
        };
        let frame = Frame {
            bytes: frame.len(),
            text: frame,
            waiting,
        };
        let mut q = self.queues.lock().unwrap();
        let frames = q.queues.entry(queue).or_default();
        frames.push_back(frame);
        if frames.len() == 1 {
            q.turns.push_back(queue);
        }
        drop(q);
        self.queued.notify_one();
    }

    /// The next frame to write, from the page whose turn it is.
    fn pop(&self) -> Option<Frame> {
        let mut q = self.queues.lock().unwrap();
        let queue = q.turns.pop_front()?;
        let frames = q.queues.get_mut(&queue)?;
        let frame = frames.pop_front();
        if frames.is_empty() {
            q.queues.remove(&queue);
        } else {
            q.turns.push_back(queue);
        }
        frame
    }

    /// Wait for the next frame to write (one writer at a time).
    pub async fn next(&self) -> Frame {
        loop {
            if let Some(frame) = self.pop() {
                return frame;
            }
            self.queued.notified().await;
        }
    }
}
