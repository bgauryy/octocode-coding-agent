//! Ctrl+G: edit the prompt in `$VISUAL`/`$EDITOR` (or the host's `externalEditor` setting).
//!
//! `prompt.md` in a private temp dir removed afterwards, `--wait`
//! added for GUI editors (they return at once otherwise and the text would be read back unedited), the launch line on
//! stdout (the terminal), a message for a missing editor, a UTF-8 byte order mark stripped (the reducer strips the
//! one trailing newline). While the editor runs a Ctrl+C is the editor's, not a request to end the session
//! (`SigintHold`). The event loop pauses its input reader and restores the terminal before calling this, then
//! re-enters. Source of truth: `modes/interactive/external-editor.ts`, `modes/interactive/reference-launcher.ts`
//! (`editorFamily`), `utils/foreground-child.ts`.

use std::io::Write;
use std::path::Path;
use std::process::Command;

use super::suspend::SigintHold;

/// The command to run: the setting, else `$VISUAL`, `$EDITOR`, then the platform default.
pub fn editor_command(setting: &str) -> String {
    editor_command_from(setting, |name| std::env::var(name).ok())
}

fn editor_command_from(setting: &str, env: impl Fn(&str) -> Option<String>) -> String {
    if !setting.trim().is_empty() {
        return setting.to_string();
    }
    ["VISUAL", "EDITOR"]
        .into_iter()
        .filter_map(env)
        .find(|value| !value.is_empty())
        .unwrap_or_else(|| if cfg!(windows) { "notepad" } else { "nano" }.to_string())
}

/// Words of a command line; quotes group inside a word and are removed (`splitConfigWords`).
pub fn split_words(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut started = false;
    let mut quote: Option<char> = None;
    for ch in text.chars() {
        match quote {
            Some(open) if ch == open => quote = None,
            Some(_) => current.push(ch),
            None if ch == '"' || ch == '\'' => {
                quote = Some(ch);
                started = true;
            }
            None if ch.is_whitespace() => {
                if started {
                    words.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            None => {
                current.push(ch);
                started = true;
            }
        }
    }
    if started {
        words.push(current);
    }
    words
}

/// The program's file name, lower case, without a Windows executable suffix (`editorProgramName`).
fn program_name(program: &str) -> String {
    let normalized = program.replace('\\', "/");
    let base = normalized.rsplit('/').next().unwrap_or(&normalized);
    let lower = base.to_lowercase();
    for suffix in [".exe", ".cmd", ".bat"] {
        if let Some(stripped) = lower.strip_suffix(suffix) {
            return stripped.to_string();
        }
    }
    lower
}

/// Whether the editor is a GUI program that returns before the file is edited unless told to `--wait`.
pub fn is_gui_editor(program: &str) -> bool {
    matches!(
        program_name(program).as_str(),
        "code"
            | "code-insiders"
            | "code - insiders"
            | "codium"
            | "vscodium"
            | "cursor"
            | "subl"
            | "sublime_text"
            | "zed"
    )
}

/// The program and its arguments for `command`, with `--wait` appended for a GUI editor that has none.
pub fn prepare_command(command: &str) -> Option<(String, Vec<String>)> {
    let mut words = split_words(command).into_iter();
    let program = words.next()?;
    let mut args: Vec<String> = words.collect();
    if is_gui_editor(&program) && !args.iter().any(|arg| arg == "--wait" || arg == "-w") {
        args.push("--wait".to_string());
    }
    Some((program, args))
}

/// A private directory for the prompt file (mode 0700 on Unix), unique per call.
fn private_temp_dir() -> std::io::Result<std::path::PathBuf> {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default();
    let dir = std::env::temp_dir().join(format!("octocode-editor-{}-{nanos}", std::process::id()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir(&dir)?;
    Ok(dir)
}

fn run(program: &str, args: &[String], file: &Path) -> Result<std::process::ExitStatus, String> {
    let mut command = if cfg!(windows) {
        let mut shell = Command::new("cmd");
        shell.arg("/C").arg(program);
        shell
    } else {
        Command::new(program)
    };
    command.args(args).arg(file);
    command
        .status()
        .map_err(|error| format!("{program}: {error}"))
}

/// Runs the editor on `text` and returns the edited text. Blocking. `Err` carries what the reducer shows after
/// `External editor failed:`.
pub fn edit(text: &str, setting: &str) -> Result<String, String> {
    // The editor's Ctrl+C is its own (`holdTerminalForChild`).
    let _hold = SigintHold::new();
    edit_with(text, &editor_command(setting), &mut std::io::stdout(), run)
}

/// Runs a terminal program the host chose (an `open` answered with `{run}`: a terminal editor on a path) in the
/// foreground with the terminal's stdio, as `$EDITOR` runs, then waits for a key so its last screen can be read before
/// Octocode takes the terminal back (`runCliInTerminal`). Blocking; its Ctrl+C is its own.
pub fn run_foreground(program: &str, args: &[String]) -> Result<(), String> {
    let _hold = SigintHold::new();
    let mut out = std::io::stdout();
    let _ = write!(
        out,
        "Running {program}\r\nOctocode resumes when it exits.\r\n"
    );
    let _ = out.flush();
    let status = std::process::Command::new(program)
        .args(args)
        .status()
        .map_err(|error| format!("{program}: {error}"));
    let code = status
        .as_ref()
        .ok()
        .and_then(std::process::ExitStatus::code);
    press_any_key(&mut out, program, code, wait_for_key);
    let status = status?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{program} exited unsuccessfully ({status})"))
    }
}

/// `<label> exited with <code>. Press any key to return to Octocode.`, then `wait` for the key, then a line break.
fn press_any_key(out: &mut impl Write, label: &str, code: Option<i32>, wait: impl FnOnce()) {
    let exit = code.map_or_else(|| "an error".to_string(), |code| code.to_string());
    let _ = write!(
        out,
        "\r\n{label} exited with {exit}. Press any key to return to Octocode."
    );
    let _ = out.flush();
    wait();
    let _ = write!(out, "\r\n");
    let _ = out.flush();
}

/// Waits for one key on the terminal in raw mode (the input reader is paused); returns at once when the terminal is
/// gone.
fn wait_for_key() {
    let raw = ratatui::crossterm::terminal::enable_raw_mode().is_ok();
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        read_one(std::io::stdin().as_raw_fd());
    }
    if raw {
        let _ = ratatui::crossterm::terminal::disable_raw_mode();
    }
}

/// Reads one chunk from `fd`: a key press, or the end of input.
#[cfg(unix)]
fn read_one(fd: std::os::fd::RawFd) {
    let mut buffer = [0u8; 64];
    loop {
        // SAFETY: `buffer` is valid for writes of its length for the duration of the call.
        let count = unsafe { libc::read(fd, buffer.as_mut_ptr().cast(), buffer.len()) };
        if count >= 0 || std::io::Error::last_os_error().kind() != std::io::ErrorKind::Interrupted {
            return;
        }
    }
}

/// `edit` with the terminal output and the process runner injected.
fn edit_with(
    text: &str,
    command: &str,
    out: &mut impl Write,
    runner: impl Fn(&str, &[String], &Path) -> Result<std::process::ExitStatus, String>,
) -> Result<String, String> {
    let (program, args) =
        prepare_command(command).ok_or_else(|| "no editor configured".to_string())?;
    let dir = private_temp_dir().map_err(|error| error.to_string())?;
    let result = (|| {
        let path = dir.join("prompt.md");
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
                .map_err(|error| error.to_string())?;
            file.write_all(text.as_bytes())
                .map_err(|error| error.to_string())?;
        }
        #[cfg(not(unix))]
        std::fs::write(&path, text).map_err(|error| error.to_string())?;
        // The terminal is back on the normal screen here: tell the user what runs (`Launching external editor`).
        let _ = writeln!(
            out,
            "Launching external editor: {command}\nOctocode will resume when the editor exits."
        );
        let _ = out.flush();
        let status = runner(&program, &args, &path)?;
        if !status.success() {
            return Err(format!("{program} exited unsuccessfully ({status})"));
        }
        let edited = std::fs::read_to_string(&path).map_err(|error| error.to_string())?;
        Ok(edited
            .strip_prefix('\u{feff}')
            .unwrap_or(&edited)
            .to_string())
    })();
    let _ = std::fs::remove_dir_all(&dir);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn status(code: i32) -> std::process::ExitStatus {
        use std::os::unix::process::ExitStatusExt;
        std::process::ExitStatus::from_raw(code << 8)
    }

    #[test]
    fn gui_editors_get_wait_once() {
        assert_eq!(
            prepare_command("code"),
            Some(("code".to_string(), vec!["--wait".to_string()]))
        );
        assert_eq!(
            prepare_command("/usr/bin/Cursor.exe -n"),
            Some((
                "/usr/bin/Cursor.exe".to_string(),
                vec!["-n".to_string(), "--wait".to_string()]
            ))
        );
        assert_eq!(
            prepare_command("code -w"),
            Some(("code".to_string(), vec!["-w".to_string()]))
        );
        assert_eq!(
            prepare_command("vim -u NONE"),
            Some((
                "vim".to_string(),
                vec!["-u".to_string(), "NONE".to_string()]
            ))
        );
        assert_eq!(prepare_command("   "), None);
    }

    #[test]
    fn words_keep_quoted_groups() {
        assert_eq!(
            split_words(r#"my-editor --flag "a b" 'c d'e"#),
            vec!["my-editor", "--flag", "a b", "c de"]
        );
    }

    #[test]
    fn command_falls_back_through_env() {
        let env = |name: &str| (name == "EDITOR").then(|| "hx".to_string());
        assert_eq!(editor_command_from("", env), "hx");
        assert_eq!(
            editor_command_from("  ", |_| None),
            if cfg!(windows) { "notepad" } else { "nano" }
        );
        assert_eq!(editor_command_from("emacs -nw", env), "emacs -nw");
    }

    #[cfg(unix)]
    #[test]
    fn edited_text_comes_back_without_bom_and_the_dir_is_removed() {
        use std::cell::RefCell;
        let seen = RefCell::new(None);
        let mut out = Vec::new();
        let result = edit_with("hello", "ed", &mut out, |_, _, file| {
            assert_eq!(std::fs::read_to_string(file).ok().as_deref(), Some("hello"));
            std::fs::write(file, "\u{feff}changed\n").map_err(|error| error.to_string())?;
            *seen.borrow_mut() = file.parent().map(Path::to_path_buf);
            Ok(status(0))
        });
        assert_eq!(result.ok().as_deref(), Some("changed\n"));
        let dir = seen.borrow().clone();
        assert!(dir.is_some_and(|dir| !dir.exists()));
        assert_eq!(
            String::from_utf8_lossy(&out),
            "Launching external editor: ed\nOctocode will resume when the editor exits.\n"
        );
    }

    #[test]
    fn a_foreground_program_ends_with_press_any_key() {
        let mut out = Vec::new();
        let mut waited = false;
        press_any_key(&mut out, "vim", Some(0), || waited = true);
        assert!(waited, "the screen is taken back only after a key");
        assert_eq!(
            String::from_utf8_lossy(&out),
            "\r\nvim exited with 0. Press any key to return to Octocode.\r\n"
        );
        let mut failed = Vec::new();
        press_any_key(&mut failed, "hx", None, || {});
        assert!(String::from_utf8_lossy(&failed).contains("hx exited with an error."));
    }

    #[cfg(unix)]
    #[test]
    fn the_key_wait_ends_on_a_key_or_the_end_of_input() {
        let mut fds = [0; 2];
        // SAFETY: `fds` has room for the two descriptors `pipe` writes.
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        // SAFETY: writing one byte from a valid buffer to the pipe's write end.
        assert_eq!(unsafe { libc::write(fds[1], b"q".as_ptr().cast(), 1) }, 1);
        read_one(fds[0]);
        // SAFETY: closing the write end this test opened.
        unsafe { libc::close(fds[1]) };
        // End of input: returns instead of waiting.
        read_one(fds[0]);
        // SAFETY: closing the read end this test opened.
        unsafe { libc::close(fds[0]) };
    }

    #[cfg(unix)]
    #[test]
    fn a_failing_editor_reports_and_cleans_up() {
        let failed = edit_with("x", "ed", &mut Vec::new(), |_, _, _| Ok(status(1)));
        assert!(failed.is_err_and(|message| message.contains("exited unsuccessfully")));
        let missing = edit_with("x", "definitely-not-an-editor-xyz", &mut Vec::new(), run);
        assert!(missing.is_err_and(|message| message.contains("definitely-not-an-editor-xyz")));
    }
}
