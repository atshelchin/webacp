//! A terminal on this computer for a management page (`docs/DESIGN.md`
//! §16.6): the person's own login shell, as if they had logged in here.
//! Only a page allowed to manage the computer may open one (the channel
//! checks); it lives as long as that page's channel, and its output goes to
//! that page only. Opening and closing one are logged and shown on the
//! desktop; what is typed and shown is not kept.

use std::ffi::OsString;
use std::io::{Read as _, Write};

use anyhow::Context as _;
use portable_pty::{Child, ChildKiller, CommandBuilder, MasterPty, PtySize, native_pty_system};
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::config::Config;

/// Terminals one page may have open at once.
pub const MAX_PER_PAGE: usize = 4;
/// Output is sent in pieces of at most this many bytes.
const CHUNK: usize = 16 * 1024;

pub const OUTPUT: &str = "_webacp/manage/terminal/output";
pub const EXIT: &str = "_webacp/manage/terminal/exit";

/// (Behind mutexes: a channel's task holds it across awaits, so it must be
/// shareable between threads.)
pub struct Terminal {
    writer: std::sync::Mutex<Box<dyn Write + Send>>,
    master: std::sync::Mutex<Box<dyn MasterPty + Send>>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

impl Drop for Terminal {
    fn drop(&mut self) {
        let _ = self.killer.kill();
    }
}

fn size(cols: u16, rows: u16) -> PtySize {
    PtySize {
        rows: rows.clamp(2, 500),
        cols: cols.clamp(10, 1000),
        pixel_width: 0,
        pixel_height: 0,
    }
}

/// The person's login shell, and its arguments.
fn shell() -> (String, Vec<String>) {
    if cfg!(windows) {
        return ("powershell.exe".into(), vec!["-NoLogo".into()]);
    }
    let shell = std::env::var("SHELL")
        .ok()
        .filter(|s| std::path::Path::new(s).is_file())
        .unwrap_or_else(|| {
            ["/bin/zsh", "/bin/bash", "/bin/sh"]
                .into_iter()
                .find(|s| std::path::Path::new(s).is_file())
                .unwrap_or("/bin/sh")
                .to_string()
        });
    (shell, vec!["-l".into()])
}

/// `program args` as a terminal runs it: in the home folder, with the login
/// shell's environment, `path` as its `PATH`, and `TERM` set. Shared by a
/// page's terminal and a management job's login (`super::manage`).
pub(crate) fn command(
    cfg: &Config,
    program: impl AsRef<std::ffi::OsStr>,
    args: &[String],
    path: OsString,
) -> CommandBuilder {
    let mut cmd = CommandBuilder::new(program);
    cmd.args(args);
    if let Some(home) = crate::device::home::home_dir() {
        cmd.cwd(home);
    }
    for (name, value) in &cfg.env.extra {
        cmd.env(name, value);
    }
    cmd.env("PATH", path);
    cmd.env("TERM", "xterm-256color");
    cmd
}

/// Start `cmd` in a new terminal of `size`: the child, and the terminal's
/// side to read and write (`what` names it in an error).
pub(crate) fn spawn(
    size: PtySize,
    cmd: CommandBuilder,
    what: &str,
) -> anyhow::Result<(Box<dyn Child + Send + Sync>, Box<dyn MasterPty + Send>)> {
    let pair = native_pty_system()
        .openpty(size)
        .context("opening a terminal")?;
    let child = pair
        .slave
        .spawn_command(cmd)
        .with_context(|| format!("starting {what}"))?;
    drop(pair.slave);
    Ok((child, pair.master))
}

/// Open terminal `id`; its output and its end go to `push` as notifications
/// (`OUTPUT {term, data}` with the bytes as base64url, `EXIT {term, code}`).
pub fn open(
    cfg: &Config,
    id: &str,
    cols: u16,
    rows: u16,
    push: mpsc::UnboundedSender<(String, Value)>,
) -> anyhow::Result<Terminal> {
    let (program, args) = shell();
    let mut cmd = command(cfg, &program, &args, OsString::from(&cfg.env.path));
    cmd.env("COLORTERM", "truecolor");
    let (mut child, master) = spawn(size(cols, rows), cmd, &program)?;
    let mut reader = master.try_clone_reader()?;
    let writer = master.take_writer()?;
    let killer = child.clone_killer();

    let term = id.to_string();
    let out = push.clone();
    std::thread::spawn(move || {
        let mut buf = vec![0u8; CHUNK];
        while let Ok(n) = reader.read(&mut buf) {
            if n == 0 {
                break;
            }
            let data = webacp_proto::auth::b64(&buf[..n]);
            if out
                .send((OUTPUT.into(), json!({ "term": term, "data": data })))
                .is_err()
            {
                break;
            }
        }
    });
    let term = id.to_string();
    std::thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code());
        let _ = push.send((EXIT.into(), json!({ "term": term, "code": code })));
    });
    Ok(Terminal {
        writer: std::sync::Mutex::new(writer),
        master: std::sync::Mutex::new(master),
        killer,
    })
}

impl Terminal {
    /// What the person typed (or pasted), as is.
    pub fn input(&mut self, data: &str) -> anyhow::Result<()> {
        let mut writer = self.writer.lock().unwrap();
        writer.write_all(data.as_bytes())?;
        writer.flush()?;
        Ok(())
    }

    pub fn resize(&self, cols: u16, rows: u16) -> anyhow::Result<()> {
        self.master.lock().unwrap().resize(size(cols, rows))
    }
}
