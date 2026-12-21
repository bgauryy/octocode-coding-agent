//! Policy, `FileGuard`, the gate question API, `ProvenanceTracker`, and `SecretScrubber`
//! for `octocode-core`.

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]
#![deny(clippy::print_stdout, clippy::print_stderr)]

mod credential;
pub mod file_guard;
mod fold_name;
pub mod gate_question;
mod mcp_call;
pub mod paths;
pub mod provenance;
pub mod read_only;
pub mod scrubber;
mod shell;
pub use shell::api as shell_parse;

pub(crate) fn static_regex(pattern: &str) -> regex::Regex {
    match regex::Regex::new(pattern) {
        Ok(re) => re,
        Err(_) => unreachable!("invalid static policy regex"),
    }
}

#[cfg(test)]
mod decision_corpus;

#[cfg(test)]
mod tests {
    use crate::scrubber::scrub_secrets;
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn scrubs_api_keys_and_bearer_headers() {
        let raw = "Key=sk-ant-api03-abcdefghijklmnopqrstuvwx and Authorization: Bearer supersecrettoken1234567890";
        let scrubbed = scrub_secrets(raw);
        assert!(!scrubbed.contains("abcdefghijklmnopqrstuvwx"));
        assert!(!scrubbed.contains("supersecrettoken1234567890"));
        assert!(scrubbed.contains("[REDACTED]"));
    }

    #[test]
    fn read_only_shell_blocks_wrappers_interpreters_redirects_git_overrides_and_home_writes() {
        use crate::read_only::check_read_only_call;

        let dir = tempdir().unwrap();
        let blocked = [
            "echo ok\nrm -rf src",
            "/bin/rm foo.txt",
            "./rm foo.txt",
            "\\rm foo.txt",
            "command rm foo.txt",
            "nohup bash -c 'touch pwn'",
            "echo a | xargs rm",
            "gawk -i inplace '{print}' a.txt",
            "awk 'BEGIN { system(\"touch x\") }'",
            "echo hi | tee out.txt",
            "touch src/new.ts",
            "mkdir src/sub",
            "mktemp -p . tmp.XXXX",
            "ln -s a b",
            "tar -xf archive.tar",
            "unzip archive.zip",
            "zip out.zip a.txt",
            "curl -o out.bin https://example.com",
            "curl -O https://example.com/a.tgz",
            "wget https://example.com/a.tgz",
            "sqlite3 app.db 'DELETE FROM t'",
            "ssh user@example.com ls",
            "scp a user@example.com:/tmp/a",
            "rsync -a src/ dst/",
            "gh pr merge 12",
            "gh api repos/o/r/issues -f title=hi",
            "echo secret &> leak.log",
            "echo secret &>> leak.log",
            "echo secret >| clobber.log",
            "ls 2> err.log",
            "git -C . checkout -b feat",
            "git -c core.hooksPath=/tmp status",
            "echo bad > ~/.zshrc",
            "echo bad > $HOME/.bashrc",
        ];
        let wrongly_allowed: Vec<&str> = blocked
            .iter()
            .copied()
            .filter(|cmd| {
                check_read_only_call("bash", &json!({ "command": cmd }), dir.path(), &[]).is_none()
            })
            .collect();
        assert!(
            wrongly_allowed.is_empty(),
            "expected read-only shell refusal for: {wrongly_allowed:?}"
        );

        let allowed = [
            "ls -la 2>/dev/null",
            "git -C . status 2>&1",
            "command -v rg",
            "mkdir -p /tmp/octo-ro-test",
            "mktemp",
            "tar -tf archive.tar",
            "gh pr view 12",
            "gh api repos/o/r/pulls",
            // The TypeScript role allows code given inline (it is not a sandbox: `node script.js` is not seen either).
            "env FOO=1 python3 -c 'open(\"a\",\"w\")'",
            "nice -n 5 node -e 'fs.writeFileSync(\"a\",\"b\")'",
        ];
        for cmd in allowed {
            assert_eq!(
                check_read_only_call("bash", &json!({ "command": cmd }), dir.path(), &[]),
                None,
                "expected read-only shell allow for: {cmd}"
            );
        }
    }

    #[test]
    fn read_only_edit_tool_checks_each_query_path_like_file() {
        use crate::read_only::check_read_only_call;

        let dir = tempdir().unwrap();
        let scratch = dir.path().join(".octocode/agent/temp/agents/me");
        std::fs::create_dir_all(&scratch).unwrap();
        let edits = json!([{ "oldText": "a", "newText": "b" }]);
        for tool in ["file", "edit"] {
            let source = json!({ "queries": [{ "path": "src/a.ts", "edits": edits }] });
            assert!(
                check_read_only_call(tool, &source, dir.path(), &[]).is_some(),
                "{tool} into the tree must be refused"
            );
            let note = scratch.join("notes.md").to_string_lossy().into_owned();
            let own = json!({ "queries": [{ "path": note, "edits": edits }] });
            assert_eq!(
                check_read_only_call(tool, &own, dir.path(), &[]),
                None,
                "{tool} into scratch"
            );
            assert!(
                check_read_only_call(tool, &json!({ "queries": [] }), dir.path(), &[]).is_some()
            );
        }
    }

    #[test]
    fn scrub_json_value_exempts_system_images_untouched_keys_and_signatures() {
        use crate::scrubber::scrub_json_value;

        let secret = "sk-ant-api03-abcdefghijklmnopqrstuvwx";
        let record = json!({
            "type": "message",
            "systemBase": secret,
            "systemMessage": { "text": secret },
            "requestTrace": { "header": secret },
            "message": {
                "role": "assistant",
                "thinkingSignature": secret,
                "content": [
                    { "type": "text", "text": format!("Leaked {secret}"), "thoughtSignature": secret },
                    { "type": "image", "data": secret },
                    { "$ref": secret }
                ]
            },
            "sysObj": {
                "role": "system",
                "content": secret
            }
        });
        let scrubbed = scrub_json_value(&record);
        assert_eq!(scrubbed["systemBase"], secret);
        assert_eq!(scrubbed["systemMessage"]["text"], secret);
        assert_eq!(scrubbed["requestTrace"]["header"], secret);
        assert_eq!(scrubbed["message"]["thinkingSignature"], secret);
        assert_eq!(
            scrubbed["message"]["content"][0]["thoughtSignature"],
            secret
        );
        assert_eq!(scrubbed["message"]["content"][1]["data"], secret);
        assert_eq!(scrubbed["message"]["content"][2]["$ref"], secret);
        assert_eq!(scrubbed["sysObj"]["content"], secret);
        assert!(
            scrubbed["message"]["content"][0]["text"]
                .as_str()
                .unwrap_or("")
                .contains("[REDACTED]")
        );
    }

    #[test]
    fn all_static_policy_regexes_initialize() {
        crate::credential::touch_static_regexes();
        crate::shell::touch_static_regexes();
    }
}
