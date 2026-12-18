//! Where, in a conversation as the person sees it, the model was given
//! something the chat does not show.
//!
//! A chat shows what the person said, what the model answered and the tools
//! it called. Between those the context holds more: before the first word
//! the agent's system prompt, its tools, skills, instruction files; with a
//! message what the page and this device put in front of it; during a turn
//! the agent's reminders, a hook's output, a skill's body. A [`Seam`] is
//! what came in at one such place, so a chat can say so there.
//!
//! Places are counted by the person's messages still in the context: seam 0
//! is everything before the first of them, seam `n` what came with or after
//! the `n`th. An agent that sums up a long conversation takes early messages
//! out of the context, so a page places a seam by the message's text
//! ([`Seam::said`]), from the end, not by counting its own.

use super::account::{Account, Author, Item};

/// What the model was given at one place and the chat does not show.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Seam {
    /// The person's message it came with or after (from 1, among those in
    /// the context); 0: before the first.
    pub turn: usize,
    /// That message's text; empty for seam 0.
    pub said: String,
    /// The items, in the order the model reads them.
    pub items: Vec<usize>,
}

/// Whether the chat leaves an item out though somebody other than the
/// person and the model put it into the context.
fn unseen(item: &Item) -> bool {
    !item.shown && !matches!(item.author, Author::You | Author::Model)
}

/// Whether an item is a message of the person's: what a chat shows as theirs.
fn message(item: &Item) -> bool {
    item.author == Author::You && item.kind == "message" && item.shown
}

/// The person's messages in an account: their items, in order.
pub fn said(account: &Account) -> Vec<usize> {
    let items = &account.items;
    (0..items.len()).filter(|i| message(&items[*i])).collect()
}

/// The seams of an account, in order; places where nothing unseen came in
/// are left out.
pub fn of(account: &Account) -> Vec<Seam> {
    let items = &account.items;
    let said = said(account);
    let mut seams: Vec<Seam> = Vec::new();
    let mut add = |turn: usize, id: usize| match seams.iter_mut().find(|seam| seam.turn == turn) {
        Some(seam) => seam.items.push(id),
        None => seams.push(Seam {
            turn,
            said: match turn {
                0 => String::new(),
                turn => items[said[turn - 1]].text.clone(),
            },
            items: vec![id],
        }),
    };
    for (id, item) in items.iter().enumerate() {
        if !unseen(item) {
            continue;
        }
        // The person's messages before it, and the one after it.
        let before = said.partition_point(|at| *at < id);
        let next = said.get(before).copied();
        // What stands in front of a message came with that message: where
        // the agent tells requests apart, what the same request first
        // carried; where it does not, what the page and this device put
        // right in front of it. Before the first message all of it is what
        // the conversation started with.
        let with_next = before > 0
            && next.is_some_and(|next| {
                if item.since > 0 && items[next].since > 0 {
                    item.since >= items[next].since
                } else {
                    items[id..next].iter().all(|between| {
                        unseen(between) && matches!(between.author, Author::Webacp | Author::App)
                    })
                }
            });
        add(before + usize::from(with_next), id);
    }
    seams.sort_by_key(|seam| seam.turn);
    seams
}
