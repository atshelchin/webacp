//! Terminal output: a little color (off when not a terminal, or with
//! `NO_COLOR`), aligned label/value rows, and paths shown with `~`.

use std::io::IsTerminal as _;
use std::path::Path;

#[derive(Clone, Copy)]
pub struct Paint {
    on: bool,
}

impl Paint {
    /// For stdout.
    pub fn out() -> Paint {
        Paint {
            on: std::env::var_os("NO_COLOR").is_none() && std::io::stdout().is_terminal(),
        }
    }

    /// For stderr.
    pub fn err() -> Paint {
        Paint {
            on: std::env::var_os("NO_COLOR").is_none() && std::io::stderr().is_terminal(),
        }
    }

    /// No colors (tests).
    #[cfg(test)]
    pub fn plain() -> Paint {
        Paint { on: false }
    }

    /// Whether colors are on.
    pub fn enabled(self) -> bool {
        self.on
    }

    fn wrap(self, code: &str, text: &str) -> String {
        if self.on {
            format!("\x1b[{code}m{text}\x1b[0m")
        } else {
            text.to_string()
        }
    }

    pub fn bold(self, text: &str) -> String {
        self.wrap("1", text)
    }
    pub fn dim(self, text: &str) -> String {
        self.wrap("2", text)
    }
    pub fn green(self, text: &str) -> String {
        self.wrap("32", text)
    }
    pub fn yellow(self, text: &str) -> String {
        self.wrap("33", text)
    }
    pub fn red(self, text: &str) -> String {
        self.wrap("31", text)
    }
    pub fn cyan(self, text: &str) -> String {
        self.wrap("36", text)
    }

    /// `  label      value`, the label dimmed and padded to `width`.
    pub fn row(self, label: &str, value: &str, width: usize) -> String {
        format!("  {}  {value}", self.dim(&format!("{label:<width$}")))
    }

    /// A status dot: green (on), yellow (waiting), dim (off).
    pub fn dot(self, state: Dot) -> String {
        match state {
            Dot::On => self.green("●"),
            Dot::Waiting => self.yellow("●"),
            Dot::Off => self.dim("○"),
        }
    }
}

pub enum Dot {
    On,
    Waiting,
    Off,
}

/// `path` with the home folder written as `~`.
pub fn tilde(path: &Path) -> String {
    if let Some(home) = crate::device::home::home_dir()
        && let Ok(rest) = path.strip_prefix(&home)
    {
        return if rest.as_os_str().is_empty() {
            "~".into()
        } else {
            format!("~/{}", rest.display())
        };
    }
    path.display().to_string()
}

/// `YYYY-MM-DD` of a Unix-milliseconds time (UTC).
pub fn date(ms: u64) -> String {
    // Days since 1970-01-01 to a civil date (Howard Hinnant's algorithm).
    let z = (ms / 86_400_000) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates() {
        assert_eq!(date(0), "1970-01-01");
        assert_eq!(date(1_796_602_000_000), "2026-12-07");
        assert_eq!(date(951_782_400_000), "2000-02-29");
    }

    #[test]
    fn no_color_when_off() {
        let p = Paint { on: false };
        assert_eq!(p.bold("x"), "x");
        assert_eq!(p.row("a", "b", 3), "  a    b");
    }
}
