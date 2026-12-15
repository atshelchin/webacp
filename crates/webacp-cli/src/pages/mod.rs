//! Where web pages meet this computer: the connection to the relay
//! (`relay`) and what waits in it for each page (`uplink`), one channel per
//! page (`channel`), the end-to-end encryption on it (`e2e`), and Web Push to
//! a page's browser when it is not connected (`push`).

pub mod channel;
pub mod e2e;
pub mod push;
pub mod relay;
pub mod uplink;
