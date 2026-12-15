//! This computer as webacp knows it: what it keeps in its home folder
//! (`home`), who it belongs to (`account`), the web apps paired with it
//! (`pairing`), and what a running `webacp up` is doing (`status`).

pub mod account;
pub mod home;
pub mod pairing;
pub mod status;

/// This computer's name.
pub fn hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: gethostname writes at most `len` bytes into `buf`.
        if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0 {
            let end = buf.iter().position(|b| *b == 0).unwrap_or(buf.len());
            let name = String::from_utf8_lossy(&buf[..end]).into_owned();
            return name.strip_suffix(".local").unwrap_or(&name).to_string();
        }
    }
    std::env::var("COMPUTERNAME").unwrap_or_else(|_| "computer".into())
}
