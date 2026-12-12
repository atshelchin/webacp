//! webacp's speech (`docs/DESIGN.md` §18): recognition and streaming
//! synthesis on this computer.
//!
//! Without the `runtime` feature this crate is what webacp itself needs to
//! know about speech: the model catalog ([`catalog`]), where things are
//! installed ([`layout`]) and the messages between webacp and the speech
//! program ([`proto`]). With it, also the engines and the program.

pub mod catalog;
pub mod layout;
pub mod proto;

#[cfg(feature = "runtime")]
pub mod audio;
#[cfg(feature = "runtime")]
pub mod engine;
#[cfg(feature = "runtime")]
pub mod features;
#[cfg(feature = "runtime")]
pub mod text;
#[cfg(feature = "runtime")]
pub mod worker;
