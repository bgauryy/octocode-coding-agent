//! An image on the clipboard, read through the helpers a Linux desktop has when `arboard` cannot (a Wayland session
//! without XWayland, WSL): `wl-paste`, `xclip`, and on WSL `powershell.exe` with `wslpath`. Every command is started with an argument list (never a shell string), a timeout and an
//! output limit, and runs on the caller's blocking task (`Effect::PasteClipboard`). PNG, JPEG, GIF and WebP
//! are taken as they are; a BMP, which no model takes, becomes a PNG.

use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::ui::rich::image::{DECODE_MAX_BYTES, decode_limited};

/// The largest clipboard image taken: the upload limit of `asset.upload` (`octocode-core-app` `assets.rs`).
pub const MAX_IMAGE_BYTES: usize = 20 * 1024 * 1024;
/// How long listing the clipboard's types, or asking `wslpath`, may take.
const LIST_TIMEOUT: Duration = Duration::from_millis(1000);
/// How long reading the image bytes may take.
const READ_TIMEOUT: Duration = Duration::from_millis(3000);
/// How long PowerShell may take to save the Windows clipboard image.
const POWERSHELL_TIMEOUT: Duration = Duration::from_millis(5000);
/// The image types taken, in order of preference.
const SUPPORTED: [&str; 5] = [
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/bmp",
];

/// An image the clipboard handed over, whole and recognised by its bytes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardImage {
    pub bytes: Vec<u8>,
    /// The file extension that matches the bytes: `png`, `jpg`, `gif` or `webp`.
    pub extension: &'static str,
}

/// What the helpers found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ImageRead {
    /// An image.
    Found(ClipboardImage),
    /// The clipboard was read and holds no usable image: nothing else is asked (an empty Wayland clipboard must not
    /// fall through to stale X11 contents).
    Empty,
    /// No helper could read the clipboard (none installed, no display, a timeout): the caller may ask `arboard`.
    Failed,
}

/// What the machine is: from the environment, or set by a test.
#[derive(Debug, Clone, Default)]
pub struct Machine {
    pub linux: bool,
    pub wayland: bool,
    pub wsl: bool,
    pub termux: bool,
    /// Where PowerShell's temporary file goes.
    pub temp_dir: PathBuf,
}

impl Machine {
    /// This machine, from the process environment and `/proc/version`.
    pub fn detect() -> Self {
        let env = |name: &str| std::env::var(name).ok().filter(|value| !value.is_empty());
        let linux = cfg!(target_os = "linux");
        Self {
            linux,
            wayland: env("WAYLAND_DISPLAY").is_some()
                || env("XDG_SESSION_TYPE").as_deref() == Some("wayland"),
            wsl: linux
                && (env("WSL_DISTRO_NAME").is_some()
                    || env("WSLENV").is_some()
                    || std::fs::read_to_string("/proc/version")
                        .is_ok_and(|text| mentions_wsl(&text))),
            termux: env("TERMUX_VERSION").is_some(),
            temp_dir: std::env::temp_dir(),
        }
    }
}

fn mentions_wsl(proc_version: &str) -> bool {
    let text = proc_version.to_ascii_lowercase();
    text.contains("microsoft") || text.contains("wsl")
}

/// A command run: its output, or `None` when it failed, timed out or printed more than the limit.
pub type Runner<'a> = dyn FnMut(&str, &[&str], Duration) -> Option<Vec<u8>> + 'a;

/// Reads the clipboard image with the real commands.
pub fn read() -> ImageRead {
    read_with(&Machine::detect(), &mut run_command)
}

/// The helper chain of `readClipboardImage`: `wl-paste` on Wayland and WSL, then `xclip`, then (WSL, nothing found)
/// PowerShell. Off Linux there are no helpers: `arboard` reads the image.
pub fn read_with(machine: &Machine, run: &mut Runner<'_>) -> ImageRead {
    if machine.termux {
        return ImageRead::Empty;
    }
    if !machine.linux {
        return ImageRead::Failed;
    }
    let mut read = None;
    if machine.wayland || machine.wsl {
        read = via_wl_paste(run);
    }
    if read.is_none() {
        read = via_xclip(run);
    }
    if machine.wsl && !matches!(read, Some(Some(_))) {
        read = via_powershell(machine, run).map(Some).or(read);
    }
    match read {
        Some(Some(image)) => ImageRead::Found(image),
        Some(None) => ImageRead::Empty,
        None => ImageRead::Failed,
    }
}

/// `Some(None)`: the clipboard was read and has no image. `None`: the helper failed.
type Outcome = Option<Option<ClipboardImage>>;

fn via_wl_paste(run: &mut Runner<'_>) -> Outcome {
    let listing = run("wl-paste", &["--list-types"], LIST_TIMEOUT)?;
    let Some(chosen) = preferred_type(&listing) else {
        return Some(None);
    };
    let data = run(
        "wl-paste",
        &["--type", &chosen, "--no-newline"],
        READ_TIMEOUT,
    )?;
    Some(recognise(data))
}

fn via_xclip(run: &mut Runner<'_>) -> Outcome {
    let listing = run(
        "xclip",
        &["-selection", "clipboard", "-t", "TARGETS", "-o"],
        LIST_TIMEOUT,
    )?;
    let Some(chosen) = preferred_type(&listing) else {
        return Some(None);
    };
    let data = run(
        "xclip",
        &["-selection", "clipboard", "-t", &chosen, "-o"],
        READ_TIMEOUT,
    )?;
    Some(recognise(data))
}

/// The Windows clipboard on WSL: PowerShell saves the image as a PNG at a path `wslpath` turned into a Windows path.
/// `None` when anything fails or the Windows clipboard has no image.
fn via_powershell(machine: &Machine, run: &mut Runner<'_>) -> Option<ClipboardImage> {
    let file = TempFile::new(&machine.temp_dir);
    let path = file.path.to_str()?;
    let windows = run("wslpath", &["-w", path], LIST_TIMEOUT)?;
    let windows = String::from_utf8(windows).ok()?;
    let windows = windows.trim();
    if windows.is_empty() {
        return None;
    }
    let quoted = windows.replace('\'', "''");
    let script = [
        "Add-Type -AssemblyName System.Windows.Forms".to_string(),
        "Add-Type -AssemblyName System.Drawing".to_string(),
        format!("$path = '{quoted}'"),
        "$img = [System.Windows.Forms.Clipboard]::GetImage()".to_string(),
        "if ($img) { $img.Save($path, [System.Drawing.Imaging.ImageFormat]::Png); Write-Output 'ok' } else { Write-Output 'empty' }".to_string(),
    ]
    .join("; ");
    let said = run(
        "powershell.exe",
        &["-NoProfile", "-Command", &script],
        POWERSHELL_TIMEOUT,
    )?;
    if String::from_utf8_lossy(&said).trim() != "ok" {
        return None;
    }
    let length = std::fs::metadata(&file.path).ok()?.len();
    if length == 0 || length > MAX_IMAGE_BYTES as u64 {
        return None;
    }
    recognise(std::fs::read(&file.path).ok()?)
}

/// The listed type to read: the first supported one in order of preference.
fn preferred_type(listing: &[u8]) -> Option<String> {
    let listed: Vec<String> = String::from_utf8_lossy(listing)
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .collect();
    SUPPORTED.iter().find_map(|wanted| {
        listed
            .iter()
            .find(|raw| {
                raw.split(';')
                    .next()
                    .is_some_and(|base| base.trim().eq_ignore_ascii_case(wanted))
            })
            .cloned()
    })
}

/// The bytes as an image, by what they are rather than by what the clipboard called them.
fn recognise(bytes: Vec<u8>) -> Option<ClipboardImage> {
    if bytes.is_empty() || bytes.len() > MAX_IMAGE_BYTES {
        return None;
    }
    let extension = match image::guess_format(&bytes).ok()? {
        image::ImageFormat::Png => "png",
        image::ImageFormat::Jpeg => "jpg",
        image::ImageFormat::Gif => "gif",
        image::ImageFormat::WebP => "webp",
        image::ImageFormat::Bmp => return bmp_to_png(&bytes),
        _ => return None,
    };
    Some(ClipboardImage { bytes, extension })
}

fn bmp_to_png(bytes: &[u8]) -> Option<ClipboardImage> {
    let decoded = decode_limited(bytes, DECODE_MAX_BYTES).ok()?;
    let mut png = std::io::Cursor::new(Vec::new());
    decoded.write_to(&mut png, image::ImageFormat::Png).ok()?;
    let bytes = png.into_inner();
    (bytes.len() <= MAX_IMAGE_BYTES).then_some(ClipboardImage {
        bytes,
        extension: "png",
    })
}

/// A file name in the temp dir that is removed when this is dropped, found or not.
struct TempFile {
    path: PathBuf,
}

impl TempFile {
    fn new(dir: &Path) -> Self {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos());
        Self {
            path: dir.join(format!(
                "octocode-wsl-clip-{}-{nanos}.png",
                std::process::id()
            )),
        }
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

/// Runs `command` with `args`, no shell, no input, and returns what it printed when it exited successfully within
/// `timeout` and printed at most `MAX_IMAGE_BYTES`; a command that is late is killed.
fn run_command(command: &str, args: &[&str], timeout: Duration) -> Option<Vec<u8>> {
    use std::io::Read as _;
    use std::process::Stdio;
    let mut child = std::process::Command::new(command)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let stdout = child.stdout.take()?;
    let (send, receive) = std::sync::mpsc::channel();
    // A detached reader: a helper that left a child holding the pipe cannot hold this call past its deadline.
    std::thread::Builder::new()
        .name("clipboard-read".to_string())
        .spawn(move || {
            let mut bytes = Vec::new();
            let _ = stdout
                .take(MAX_IMAGE_BYTES as u64 + 1)
                .read_to_end(&mut bytes);
            let _ = send.send(bytes);
        })
        .ok()?;
    let deadline = std::time::Instant::now() + timeout;
    let succeeded = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            _ => break false,
        }
    };
    if !succeeded {
        let _ = child.kill();
        let _ = child.wait();
        return None;
    }
    let bytes = receive
        .recv_timeout(
            deadline
                .saturating_duration_since(std::time::Instant::now())
                .max(Duration::from_millis(200)),
        )
        .ok()?;
    (bytes.len() <= MAX_IMAGE_BYTES).then_some(bytes)
}

#[cfg(test)]
mod tests;
