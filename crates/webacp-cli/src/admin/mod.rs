//! Looking after this computer so nobody has to sit at it: managing it from
//! a web page (`manage`, with its login-shell `terminal`), updating webacp
//! by itself (`update`), and running `webacp up` as a background service
//! (`service`).

pub mod manage;
pub mod service;
pub mod terminal;
pub mod update;
