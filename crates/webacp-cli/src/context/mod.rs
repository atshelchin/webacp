//! What went into a conversation's context, from the agent's own account.
//!
//! An agent sends the model much more than the person's words: its system
//! prompt, tool definitions, skills, instruction files, memory, reminders.
//! ACP carries none of that, but some agents write it down on this computer.
//! These readers turn those files into what the model was given, and say how
//! far it can be trusted:
//!
//! - [`claude`]: Claude Code records each request it sends, with a digest of
//!   the whole body, so a request can be rebuilt and checked to the byte.
//! - [`codex`]: Codex records each item of the model's input in order, tagged
//!   with what it is; there is nothing to check it against.
//! - [`grok`]: Grok Build keeps the history as the model reads it, with its
//!   system prompt, its tools and the instruction files it read; nothing to
//!   check it against either.
//! - [`pi`]: pi keeps its system prompt in sections, its tools and every
//!   message, as a tree of lines; nothing to check it against.
//!
//! The formats are the agents' own and not documented: every reader takes a
//! line it does not know as absent, and says what it could not rebuild
//! instead of guessing.
//!
//! Around them:
//!
//! - [`ledger`]: what the device itself gave the agent, written down beside
//!   the conversation's record, and who sent each text that passed.
//! - [`account`]: a conversation's context as items, each with its author.
//! - [`scan`]: signs that a text steers the model behind the person's back.
//! - [`sources`]: the standing sources of a context (each skill, file, MCP
//!   server), and which of them the person has looked at.
//! - [`seams`]: where in the conversation the model was given something the
//!   chat does not show.
//! - [`api`]: what a page is told (`_webacp/context`).

pub mod account;
pub mod api;
pub mod claude;
pub mod codex;
pub mod grok;
pub mod ledger;
pub mod pi;
pub mod scan;
pub mod seams;
pub mod sources;

#[cfg(test)]
mod tests;

/// Whether `session` is safe to look for as a file name: agents make these
/// ids, and a page passes them on.
pub fn plain_id(session: &str) -> bool {
    !session.is_empty()
        && session.len() <= 128
        && session
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}
