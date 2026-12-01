//! The shell's own command line (without `--open`: the document argument is interpreted separately by `open_arg` so `--home`'s value is not mistaken for a file).

use std::path::{Path, PathBuf};

/// The single list of flags that take a value: `open_arg` uses it to skip those values, or the
/// `/tmp/h` of `--home /tmp/h` would be read as a "document path double-clicked in".
pub const VALUE_FLAGS: [&str; 5] = ["--home", "--workspace", "--cli-path", "--port", "--hold"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellOptions {
    pub smoke: bool,
    /// The shell's own `HREADER_HOME/.hreader/daemon.json` — must be isolated from the CLI's
    /// default home, or a `hr serve` the user runs elsewhere would be adopted as the shell's own daemon.
    pub home: PathBuf,
    pub workspace: PathBuf,
    pub cli_path: Option<PathBuf>,
    pub port: Option<u16>,
    /// `--hold <secs>`: stay alive N seconds without a window (the testable entry for shutdown cleanup).
    pub hold: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OptionsError {
    MissingValue(String),
    UnknownFlag(String),
    BadPort(String),
    BadHold(String),
}

impl std::fmt::Display for OptionsError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::MissingValue(flag) => write!(formatter, "{flag} 后面要跟一个值"),
            Self::UnknownFlag(flag) => write!(formatter, "不认识的参数 {flag}"),
            Self::BadPort(raw) => write!(formatter, "--port 必须是 1..65535 的整数（收到 {raw}）"),
            Self::BadHold(raw) => write!(formatter, "--hold 必须是秒数（收到 {raw}）"),
        }
    }
}

/// `argv` excludes the program name; relative paths resolve against `cwd` (which is `/` for a Finder double-click).
pub fn parse(
    argv: &[String],
    cwd: &Path,
    default_home: &Path,
) -> Result<ShellOptions, OptionsError> {
    let mut options = ShellOptions {
        smoke: false,
        home: default_home.to_path_buf(),
        workspace: cwd.to_path_buf(),
        cli_path: None,
        port: None,
        hold: None,
    };
    let mut index = 0;
    while index < argv.len() {
        let token = argv[index].as_str();
        index += 1;
        let value = |index: &mut usize| -> Result<&String, OptionsError> {
            let found = argv
                .get(*index)
                .ok_or(OptionsError::MissingValue(token.to_string()))?;
            *index += 1;
            Ok(found)
        };
        match token {
            "--smoke" => options.smoke = true,
            "--home" => options.home = resolve(value(&mut index)?, cwd),
            "--workspace" => options.workspace = resolve(value(&mut index)?, cwd),
            "--cli-path" => options.cli_path = Some(resolve(value(&mut index)?, cwd)),
            "--port" => {
                let raw = value(&mut index)?.to_string();
                let port = raw
                    .parse::<u16>()
                    .map_err(|_| OptionsError::BadPort(raw.clone()))?;
                if port == 0 {
                    return Err(OptionsError::BadPort(raw));
                }
                options.port = Some(port);
            }
            "--hold" => {
                let raw = value(&mut index)?.to_string();
                let seconds = raw
                    .parse::<u64>()
                    .map_err(|_| OptionsError::BadHold(raw.clone()))?;
                // `--hold` is a debugging switch; without a cap, `Instant + Duration::from_secs(u64::MAX)`
                // would overflow and panic.
                if seconds > 86_400 {
                    return Err(OptionsError::BadHold(raw));
                }
                options.hold = Some(seconds);
            }
            "--open" => {
                // The value belongs to `open_arg`; it is only skipped here so it is not read as an unknown flag.
                value(&mut index)?;
            }
            other if other.starts_with("-psn_") => {}
            other if other.starts_with('-') => {
                return Err(OptionsError::UnknownFlag(other.to_string()))
            }
            // A positional argument can only be the double-click path handed over by LaunchServices — leave it to `open_arg`.
            _ => {}
        }
    }
    Ok(options)
}

fn resolve(raw: &str, cwd: &Path) -> PathBuf {
    let path = Path::new(raw);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        cwd.join(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|item| (*item).to_string()).collect()
    }

    fn parse_in(items: &[&str]) -> Result<ShellOptions, OptionsError> {
        parse(&argv(items), Path::new("/cwd"), Path::new("/home/user"))
    }

    fn defaults() -> ShellOptions {
        ShellOptions {
            smoke: false,
            home: PathBuf::from("/home/user"),
            workspace: PathBuf::from("/cwd"),
            cli_path: None,
            port: None,
            hold: None,
        }
    }

    #[test]
    fn no_arguments_keeps_cli_defaults() {
        assert_eq!(parse_in(&[]), Ok(defaults()));
    }

    #[test]
    fn flags_override_each_field() {
        let parsed = parse_in(&[
            "--smoke",
            "--home",
            "/tmp/h",
            "--workspace",
            "/tmp/ws",
            "--cli-path",
            "/opt/hr",
            "--port",
            "8123",
            "--hold",
            "3",
        ])
        .expect("valid args");
        assert_eq!(
            parsed,
            ShellOptions {
                smoke: true,
                home: PathBuf::from("/tmp/h"),
                workspace: PathBuf::from("/tmp/ws"),
                cli_path: Some(PathBuf::from("/opt/hr")),
                port: Some(8123),
                hold: Some(3),
            }
        );
    }

    #[test]
    fn relative_directories_resolve_against_cwd() {
        let parsed =
            parse_in(&["--home", ".hreader-home", "--workspace", "docs"]).expect("relative paths");
        assert_eq!(parsed.home, PathBuf::from("/cwd/.hreader-home"));
        assert_eq!(parsed.workspace, PathBuf::from("/cwd/docs"));
    }

    #[test]
    fn open_value_is_not_read_as_a_directory() {
        let parsed = parse_in(&["--open", "/ws/a.html", "--home", "/tmp/h"]).expect("valid args");
        assert_eq!(parsed.home, PathBuf::from("/tmp/h"));
    }

    #[test]
    fn missing_value_unknown_flag_and_bad_port_are_errors() {
        assert_eq!(
            parse_in(&["--home"]),
            Err(OptionsError::MissingValue("--home".to_string()))
        );
        assert_eq!(
            parse_in(&["--nope"]),
            Err(OptionsError::UnknownFlag("--nope".to_string()))
        );
        assert_eq!(
            parse_in(&["--port", "0"]),
            Err(OptionsError::BadPort("0".to_string()))
        );
        assert_eq!(
            parse_in(&["--port", "70000"]),
            Err(OptionsError::BadPort("70000".to_string()))
        );
        assert_eq!(
            parse_in(&["--hold", "soon"]),
            Err(OptionsError::BadHold("soon".to_string()))
        );
    }

    #[test]
    fn hold_is_capped_below_instant_overflow() {
        // `--hold` feeds `Instant::now() + Duration::from_secs(n)`: u64::MAX overflows and panics outright.
        assert_eq!(
            parse_in(&["--hold", &u64::MAX.to_string()]),
            Err(OptionsError::BadHold(u64::MAX.to_string()))
        );
        assert_eq!(
            parse_in(&["--hold", "86401"]),
            Err(OptionsError::BadHold("86401".to_string()))
        );
        assert_eq!(
            parse_in(&["--hold", "86400"]).map(|o| o.hold),
            Ok(Some(86400))
        );
    }
}
