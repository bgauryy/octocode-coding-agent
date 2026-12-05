//! Replays `fixtures/file-guard.json` (written by `test/octocode/file-guard-parity.test.ts` from the guard TypeScript
//! had) against the Rust guard: every asking step must answer what TypeScript answered, byte for byte.

use octocode_core_policy::file_guard::{
    ContextRead, FileGuard, FileMutationMode, KnownContent, LineRange, Reader, lost_anchor,
    own_edit, sha256_hex,
};
use serde_json::{Value, json};
use std::fs;
use std::path::{Path, PathBuf};

fn text(step: &Value, key: &str) -> String {
    step[key].as_str().unwrap_or_default().to_owned()
}

fn range(value: &Value) -> LineRange {
    LineRange {
        first: value[0].as_u64().unwrap(),
        last: value[1].as_u64(),
    }
}

fn known(value: &Value) -> Option<KnownContent> {
    value.is_object().then(|| KnownContent {
        sha256: text(value, "sha256"),
        size: value["size"].as_u64().unwrap(),
    })
}

fn mode(step: &Value) -> FileMutationMode {
    FileMutationMode::parse(step["mode"].as_str().unwrap()).unwrap()
}

fn run(dir: &Path, steps: &[Value]) -> Vec<Value> {
    let at = |file: &str| -> PathBuf { dir.join(file) };
    let mut guard = FileGuard::new();
    let mut modified_by: Option<String> = None;
    let mut answers = Vec::new();
    for step in steps {
        let path = text(step, "path");
        let by_now = modified_by.clone();
        let mut modifier = || {
            by_now
                .as_ref()
                .map_or_else(String::new, |by| format!(" {by}"))
        };
        match step["op"].as_str().unwrap() {
            "write" => {
                let file = at(&path);
                fs::create_dir_all(file.parent().unwrap()).unwrap();
                let content = text(step, "content");
                let bytes = if step["base64"] == json!(true) {
                    base64_decode(&content)
                } else {
                    content.into_bytes()
                };
                fs::write(&file, bytes).unwrap();
                set_mode(&file);
            }
            "rm" => fs::remove_dir_all(at(&path))
                .or_else(|_| fs::remove_file(at(&path)))
                .unwrap(),
            "mkdir" => fs::create_dir_all(at(&path)).unwrap(),
            "symlink" => symlink(&at(&text(step, "target")), &at(&path)),
            "mtime" => set_times(&at(&path), step["seconds"].as_i64().unwrap()),
            "reader" => guard.set_reader(
                step["mcp"]
                    .as_str()
                    .map_or(Reader::Bash, |name| Reader::Mcp(name.to_owned())),
            ),
            "modifiedBy" => modified_by = step["text"].as_str().map(str::to_owned),
            "record" => guard.record(
                &at(&path),
                known(&step["known"]).as_ref(),
                step["partial"] == json!(true),
                step.get("lines").map(range),
            ),
            "edited" => {
                let written = known(&step["known"]);
                let link = step.get("link").map(|link| {
                    let before = text(link, "before");
                    own_edit(
                        &sha256_hex(before.as_bytes()),
                        &written.as_ref().unwrap().sha256,
                        before.as_bytes(),
                        &text(link, "after"),
                    )
                });
                guard.edited(
                    &at(&path),
                    written.as_ref(),
                    step["lineDelta"].as_i64(),
                    link,
                );
            }
            "stale" => guard.stale(&at(&path)),
            "forget" => guard.forget(&at(&path)),
            "restore" => {
                let entries: Vec<ContextRead> = step["entries"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|entry| ContextRead {
                        file: at(&text(entry, "path")),
                        at: entry["at"].as_f64().unwrap(),
                        partial: entry["partial"] == json!(true),
                        lines: entry["lines"]
                            .as_array()
                            .map(|lines| lines.iter().map(range).collect())
                            .unwrap_or_default(),
                    })
                    .collect();
                guard.restore(&entries);
            }
            "inspect" => {
                let got = guard.inspect(&at(&path), mode(step), &path, &mut modifier);
                answers.push(json!({
                    "refusal": got.refusal,
                    "exists": got.current.is_some(),
                    "fileMode": got.current.map(|stat| stat.mode),
                    "expected": got.expected,
                    "lines": got.lines.map(|lines| lines.iter().map(|r| json!([r.first, r.last])).collect::<Vec<_>>()),
                    "stale": got.stale,
                    "unread": got.unread,
                    "by": got.by,
                }));
            }
            "check" => answers.push(json!(guard.check(
                &at(&path),
                mode(step),
                &path,
                &mut modifier
            ))),
            "wholeReadDigest" => answers.push(json!(guard.whole_read_digest(&at(&path)))),
            "ownLine" => answers.push(json!(guard.own_line(
                &at(&path),
                &sha256_hex(text(step, "of").as_bytes()),
                step["line"].as_u64().unwrap()
            ))),
            "lostAnchor" => {
                let edits: Vec<(String, bool)> = step["edits"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|edit| (text(edit, "oldText"), edit["replaceAll"] == json!(true)))
                    .collect();
                answers.push(json!(lost_anchor(
                    &text(step, "display"),
                    &edits,
                    &text(step, "content"),
                    guard.reader(),
                    &text(step, "by"),
                    step["unread"] == json!(true),
                )));
            }
            other => panic!("unknown step {other}"),
        }
    }
    answers
}

fn base64_decode(text: &str) -> Vec<u8> {
    const ALPHABET: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = Vec::new();
    let mut buffer = 0_u32;
    let mut bits = 0;
    for byte in text.bytes().filter(|byte| *byte != b'=') {
        let value = ALPHABET.iter().position(|c| *c == byte).unwrap();
        buffer = (buffer << 6) | u32::try_from(value).unwrap();
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push(u8::try_from((buffer >> bits) & 0xff).unwrap());
        }
    }
    out
}

#[cfg(unix)]
fn set_mode(file: &Path) {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(file, fs::Permissions::from_mode(0o644)).unwrap();
}

#[cfg(unix)]
fn symlink(target: &Path, link: &Path) {
    std::os::unix::fs::symlink(target, link).unwrap();
}

fn set_times(file: &Path, seconds: i64) {
    let time =
        std::time::UNIX_EPOCH + std::time::Duration::from_secs(u64::try_from(seconds).unwrap());
    fs::File::options()
        .write(true)
        .open(file)
        .unwrap()
        .set_times(fs::FileTimes::new().set_accessed(time).set_modified(time))
        .unwrap();
}

#[test]
fn the_rust_guard_answers_as_the_typescript_guard_did() {
    let fixture: Value = serde_json::from_str(
        &fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/file-guard.json"))
            .unwrap(),
    )
    .unwrap();
    let scenarios = fixture.as_array().unwrap();
    assert!(!scenarios.is_empty());
    for scenario in scenarios {
        let dir = tempfile::tempdir().unwrap();
        let root = fs::canonicalize(dir.path()).unwrap();
        let answers = run(&root, scenario["steps"].as_array().unwrap());
        let expected = scenario["answers"].as_array().unwrap();
        assert_eq!(answers.len(), expected.len(), "{}", scenario["name"]);
        for (index, (got, want)) in answers.iter().zip(expected).enumerate() {
            assert_eq!(got, want, "{} answer {index}", scenario["name"]);
        }
    }
}
