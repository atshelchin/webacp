//! Bounded text queues between a socket, a channel and a child process.
//! A reader task can wait for space. A synchronous producer must fail the
//! affected stream on overflow, since losing even one RPC can strand a caller.

use std::sync::Arc;
use tokio::sync::{OwnedSemaphorePermit, Semaphore, mpsc};

pub const BYTES: usize = 64 * 1024 * 1024;
type Item = (String, OwnedSemaphorePermit);

pub struct Sender {
    tx: mpsc::Sender<Item>,
    space: Arc<Semaphore>,
    limit: usize,
}

pub struct Receiver(mpsc::Receiver<Item>);

pub fn channel() -> (Sender, Receiver) {
    bounded(1024, BYTES)
}

fn bounded(count: usize, bytes: usize) -> (Sender, Receiver) {
    let (tx, rx) = mpsc::channel(count);
    (
        Sender {
            tx,
            space: Arc::new(Semaphore::new(bytes)),
            limit: bytes,
        },
        Receiver(rx),
    )
}

impl Sender {
    pub fn is_closed(&self) -> bool {
        self.tx.is_closed() || self.space.is_closed()
    }

    /// Discard queued messages when the producer has lost a frame. An
    /// ordinary drop of the sender still delivers the whole backlog.
    pub fn abort(&self) {
        self.space.close();
    }

    pub fn try_send(&self, text: String) -> bool {
        let Ok(bytes) = u32::try_from(text.len()) else {
            return false;
        };
        let Ok(permit) = self.space.clone().try_acquire_many_owned(bytes) else {
            return false;
        };
        self.tx.try_send((text, permit)).is_ok()
    }

    pub async fn send(&self, text: String) -> bool {
        if text.len() > self.limit {
            return false;
        }
        let permit = tokio::select! {
            _ = self.tx.closed() => return false,
            result = self.space.clone().acquire_many_owned(text.len() as u32) => match result {
                Ok(permit) => permit,
                Err(_) => return false,
            },
        };
        self.tx.send((text, permit)).await.is_ok()
    }
}

impl Receiver {
    pub async fn recv(&mut self) -> Option<String> {
        let (text, permit) = self.0.recv().await?;
        // Every queued item carries a permit on this pipe's semaphore.
        // Check at dequeue so abort also covers already accepted items.
        (!permit.semaphore().is_closed()).then_some(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn abort_discards_the_backlog_only_on_that_pipe() {
        let (tx, mut rx) = bounded(2, 4);
        let (other, mut normal) = bounded(2, 4);
        for text in ["one", "!"] {
            assert!(tx.try_send(text.into()));
            assert!(other.try_send(text.into()));
        }
        assert!(!tx.try_send("x".into()));
        tx.abort();
        assert!(tx.is_closed());
        assert!(!tx.send("x".into()).await);
        drop(tx);
        drop(other);
        assert!(rx.recv().await.is_none());
        assert_eq!(normal.recv().await.as_deref(), Some("one"));
        assert_eq!(normal.recv().await.as_deref(), Some("!"));
        assert!(normal.recv().await.is_none());
    }

    #[tokio::test]
    async fn limits_bytes_and_count_and_releases_space_on_receive() {
        let (tx, mut rx) = bounded(2, 4);
        assert!(!tx.send("abcde".into()).await);
        assert!(tx.try_send("abcd".into()));
        assert!(!tx.try_send("e".into()));
        assert!(tx.try_send(String::new()));
        assert!(!tx.try_send(String::new()));
        assert_eq!(rx.recv().await.as_deref(), Some("abcd"));
        assert!(tx.send("1234".into()).await);
        drop(rx);
        assert!(!tx.send("x".into()).await);
    }
}
