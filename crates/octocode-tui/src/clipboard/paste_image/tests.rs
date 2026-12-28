use super::*;
use std::cell::RefCell;

/// A PNG header: enough for `image::guess_format`.
const PNG: [u8; 16] = [
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52,
];

fn linux(wayland: bool, wsl: bool) -> Machine {
    Machine {
        linux: true,
        wayland,
        wsl,
        termux: false,
        temp_dir: std::env::temp_dir(),
    }
}

fn png_image() -> ImageRead {
    ImageRead::Found(ClipboardImage {
        bytes: PNG.to_vec(),
        extension: "png",
    })
}

/// Runs `read_with` against a fake that answers each command by name; returns the result and the commands run.
fn run_fake(
    machine: &Machine,
    mut answer: impl FnMut(&str, &[&str]) -> Option<Vec<u8>>,
) -> (ImageRead, Vec<String>) {
    let calls = RefCell::new(Vec::new());
    let result = read_with(machine, &mut |command, args, _| {
        calls
            .borrow_mut()
            .push(format!("{command} {}", args.join(" ")));
        answer(command, args)
    });
    (result, calls.into_inner())
}

fn names(calls: &[String]) -> Vec<&str> {
    calls
        .iter()
        .map(|call| call.split(' ').next().unwrap_or_default())
        .collect()
}

#[test]
fn wayland_reads_the_listed_image_with_wl_paste_and_asks_nothing_else() {
    let (read, calls) = run_fake(&linux(true, false), |_, args| {
        Some(if args.contains(&"--list-types") {
            b"text/plain\nimage/png\n".to_vec()
        } else {
            PNG.to_vec()
        })
    });
    assert_eq!(read, png_image());
    assert_eq!(
        calls,
        [
            "wl-paste --list-types",
            "wl-paste --type image/png --no-newline"
        ]
    );
}

#[test]
fn an_empty_wayland_clipboard_stops_the_chain() {
    let (read, calls) = run_fake(&linux(true, false), |_, _| Some(b"text/plain\n".to_vec()));
    assert_eq!(read, ImageRead::Empty);
    assert_eq!(
        calls,
        ["wl-paste --list-types"],
        "no xclip after an empty answer"
    );
}

#[test]
fn x11_reads_the_image_with_xclip() {
    let (read, calls) = run_fake(&linux(false, false), |_, args| {
        Some(if args.contains(&"TARGETS") {
            b"TARGETS\nimage/png\n".to_vec()
        } else {
            PNG.to_vec()
        })
    });
    assert_eq!(read, png_image());
    assert_eq!(
        calls,
        [
            "xclip -selection clipboard -t TARGETS -o",
            "xclip -selection clipboard -t image/png -o"
        ]
    );
}

#[test]
fn a_failed_targets_listing_is_a_failure_and_is_not_probed_further() {
    let (read, calls) = run_fake(&linux(false, false), |_, _| None);
    assert_eq!(read, ImageRead::Failed);
    assert_eq!(calls.len(), 1);
}

#[test]
fn wl_paste_failing_falls_back_to_xclip() {
    let (read, calls) = run_fake(&linux(true, false), |command, args| match command {
        "wl-paste" => None,
        _ if args.contains(&"TARGETS") => Some(b"image/png\n".to_vec()),
        _ => Some(PNG.to_vec()),
    });
    assert_eq!(read, png_image());
    assert_eq!(names(&calls), ["wl-paste", "xclip", "xclip"]);
}

#[test]
fn a_bmp_becomes_a_png_with_the_same_pixels() {
    let picture =
        image::RgbImage::from_fn(3, 2, |x, y| image::Rgb([x as u8 * 80, y as u8 * 90, 7]));
    let mut bmp = std::io::Cursor::new(Vec::new());
    picture
        .write_to(&mut bmp, image::ImageFormat::Bmp)
        .expect("a BMP is written");
    let bmp = bmp.into_inner();
    let (read, calls) = run_fake(&linux(true, false), |_, args| {
        Some(if args.contains(&"--list-types") {
            b"image/bmp\n".to_vec()
        } else {
            bmp.clone()
        })
    });
    assert_eq!(calls[1], "wl-paste --type image/bmp --no-newline");
    let ImageRead::Found(found) = read else {
        panic!("{read:?}");
    };
    assert_eq!(found.extension, "png");
    assert_eq!(
        image::guess_format(&found.bytes).ok(),
        Some(image::ImageFormat::Png)
    );
    let decoded = image::load_from_memory(&found.bytes).expect("a PNG is read");
    assert_eq!(decoded.to_rgb8(), picture);
}

#[test]
fn a_damaged_or_oversized_bmp_is_no_image() {
    assert!(recognise(b"BM damaged".to_vec()).is_none());
    let mut bmp = std::io::Cursor::new(Vec::new());
    image::RgbImage::new(1, 1)
        .write_to(&mut bmp, image::ImageFormat::Bmp)
        .expect("a BMP is written");
    let mut bmp = bmp.into_inner();
    // The header claims 30000 x 30000 pixels: far more than the decoder may allocate.
    bmp[18..22].copy_from_slice(&30_000_i32.to_le_bytes());
    bmp[22..26].copy_from_slice(&30_000_i32.to_le_bytes());
    assert!(recognise(bmp).is_none());
}

#[test]
fn the_type_is_taken_in_order_of_preference_with_its_parameters_kept() {
    assert_eq!(
        preferred_type(b"image/webp\nimage/jpeg;charset=x\nimage/png\n").as_deref(),
        Some("image/png")
    );
    assert_eq!(
        preferred_type(b"IMAGE/JPEG; q=1\nimage/gif\n").as_deref(),
        Some("IMAGE/JPEG; q=1")
    );
    assert_eq!(
        preferred_type(b"image/bmp\nimage/png\n").as_deref(),
        Some("image/png"),
        "BMP comes last"
    );
    assert_eq!(preferred_type(b"text/plain\nimage/tiff\n"), None);
}

#[test]
fn what_the_clipboard_calls_a_type_does_not_matter_the_bytes_decide() {
    assert!(recognise(b"not an image".to_vec()).is_none());
    assert!(recognise(Vec::new()).is_none());
    let jpeg = [0xff, 0xd8, 0xff, 0xe0, 0, 16, b'J', b'F', b'I', b'F', 0, 1];
    assert_eq!(
        recognise(jpeg.to_vec()).map(|image| image.extension),
        Some("jpg")
    );
}

#[test]
fn wsl_asks_windows_for_a_png_when_the_linux_helpers_have_none() {
    let dir = std::env::temp_dir();
    let machine = Machine {
        temp_dir: dir,
        ..linux(false, true)
    };
    let saved = RefCell::new(None::<PathBuf>);
    let (read, calls) = run_fake(&machine, |command, args| match command {
        "wl-paste" | "xclip" => None,
        "wslpath" => {
            *saved.borrow_mut() = Some(PathBuf::from(args[1]));
            Some(b"C:\\Users\\O'Hare\\clip.png\n".to_vec())
        }
        "powershell.exe" => {
            assert_eq!(&args[..2], ["-NoProfile", "-Command"]);
            assert_eq!(
                args.len(),
                3,
                "the script is one argument, not a shell string"
            );
            assert!(
                args[2].contains("$path = 'C:\\Users\\O''Hare\\clip.png'"),
                "{}",
                args[2]
            );
            let path = saved
                .borrow()
                .clone()
                .expect("wslpath ran before powershell");
            std::fs::write(path, PNG).expect("the temp file is writable");
            Some(b"ok\n".to_vec())
        }
        other => panic!("unexpected command {other}"),
    });
    assert_eq!(read, png_image());
    assert_eq!(
        names(&calls),
        ["wl-paste", "xclip", "wslpath", "powershell.exe"]
    );
    let path = saved.into_inner().expect("a temp path");
    assert!(!path.exists(), "the temp file is removed");
}

#[test]
fn wsl_with_nothing_on_the_windows_clipboard_cleans_up_and_reports_a_failure() {
    let saved = RefCell::new(None::<PathBuf>);
    let (read, _) = run_fake(&linux(false, true), |command, args| match command {
        "wslpath" => {
            *saved.borrow_mut() = Some(PathBuf::from(args[1]));
            Some(b"C:\\clip.png\n".to_vec())
        }
        "powershell.exe" => Some(b"empty\n".to_vec()),
        _ => None,
    });
    assert_eq!(read, ImageRead::Failed);
    let path = saved.into_inner().expect("a temp path");
    assert!(!path.exists());
}

#[test]
fn termux_and_other_platforms_run_no_helper() {
    let termux = Machine {
        termux: true,
        ..linux(true, false)
    };
    let (read, calls) = run_fake(&termux, |_, _| panic!("no command on Termux"));
    assert_eq!((read, calls.len()), (ImageRead::Empty, 0));
    let mac = Machine::default();
    let (read, calls) = run_fake(&mac, |_, _| panic!("no helper off Linux"));
    assert_eq!((read, calls.len()), (ImageRead::Failed, 0));
}

#[test]
fn wsl_detection_reads_the_kernel_version() {
    assert!(mentions_wsl("Linux version 5.15 (microsoft-standard-WSL2)"));
    assert!(!mentions_wsl("Linux version 6.1 (debian)"));
}

#[cfg(unix)]
#[test]
fn the_runner_returns_output_kills_a_late_command_and_refuses_a_huge_one() {
    let started = std::time::Instant::now();
    assert_eq!(
        run_command("printf", &["abc"], Duration::from_secs(2)),
        Some(b"abc".to_vec())
    );
    assert_eq!(run_command("false", &[], Duration::from_secs(2)), None);
    assert_eq!(
        run_command("no-such-clipboard-tool", &[], Duration::from_secs(2)),
        None
    );
    assert_eq!(
        run_command("sleep", &["5"], Duration::from_millis(100)),
        None
    );
    assert_eq!(
        run_command(
            "head",
            &["-c", "21000000", "/dev/zero"],
            Duration::from_secs(10)
        ),
        None,
        "more than the image limit is refused"
    );
    assert!(started.elapsed() < Duration::from_secs(8));
}
