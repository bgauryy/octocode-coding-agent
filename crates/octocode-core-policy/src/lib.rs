//! Policy, `FileGuard`, 8-step `GateJudge`, `ProvenanceTracker`, and `SecretScrubber`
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

pub mod file_guard;
pub mod gate;
pub mod provenance;
pub mod read_only;
pub mod scrubber;

#[cfg(test)]
mod tests {
    use crate::file_guard::{FileGuard, FileMutationMode, KnownContent, LineRange, sha256_hex};
    use crate::gate::{GateDecision, GateJudge, GateStep};
    use crate::scrubber::scrub_secrets;
    use octocode_core_contracts::rpc::RunCapabilityLease;
    use serde_json::json;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn file_guard_isolates_siblings_and_enforces_partial_line_coverage() {
        let dir = tempdir().unwrap();
        let target = dir.path().join("sample.ts");
        let content = "line1\nline2\nline3\nline4\n";
        fs::write(&target, content).unwrap();

        let mut guard_a = FileGuard::new(dir.path());
        let guard_b = FileGuard::new(dir.path());

        // Partial read of lines 1..=2 allows Edit, but blocks full Write!
        guard_a.record_read(
            &target,
            Some(KnownContent {
                sha256: sha256_hex(content.as_bytes()),
                size: content.len() as u64,
            }),
            true,
            Some(LineRange { from: 1, to: 2 }),
        );
        let write_err = guard_a
            .inspect_mutation(&target, FileMutationMode::Write, "sample.ts")
            .unwrap_err();
        assert!(write_err.contains("lines 3-4"));

        // Sibling B has NOT read sample.ts -> Write refused on B even after A reads whole file!
        guard_a.record_read(
            &target,
            Some(KnownContent {
                sha256: sha256_hex(content.as_bytes()),
                size: content.len() as u64,
            }),
            true,
            Some(LineRange { from: 3, to: 4 }),
        );
        assert!(
            guard_a
                .inspect_mutation(&target, FileMutationMode::Write, "sample.ts")
                .is_ok()
        );
        let b_err = guard_b
            .inspect_mutation(&target, FileMutationMode::Write, "sample.ts")
            .unwrap_err();
        assert!(b_err.contains("was not read in this session"));
    }

    #[test]
    fn gate_judge_enforces_metadata_ssrf_read_only_and_loop_guard() {
        let dir = tempdir().unwrap();
        let scratch = dir.path().join("scratch");
        fs::create_dir_all(&scratch).unwrap();

        let lease = RunCapabilityLease {
            run_id: "r-1".to_owned(),
            agent_id: "researcher-1".to_owned(),
            cwd: dir.path().to_string_lossy().into_owned(),
            read_only: true,
            lean: false,
            hooks: "off".to_owned(),
            permission_mode: "full".to_owned(),
            permission_grants: vec![],
            local_research_preauthorized: true,
            allowed_scratch_roots: vec![scratch.to_string_lossy().into_owned()],
            allowed_write_roots: vec![],
        };
        let mut judge = GateJudge::new(lease, false);
        judge.set_max_identical_calls(2);

        // 1. Metadata SSRF blocked immediately
        let meta = judge.evaluate(
            "bash",
            &json!({ "command": "curl http://169.254.169.254/latest/meta-data" }),
            |_| None,
        );
        assert!(matches!(
            meta,
            GateDecision::Deny {
                step: GateStep::Metadata,
                ..
            }
        ));

        // 2. Read-only blocks repo source write, allows scratch write & `.octocode/agent/<topic>/report.md`
        let repo_write = judge.evaluate(
            "file",
            &json!({ "queries": [{ "type": "write", "path": "src/main.rs", "content": "x" }] }),
            |_| None,
        );
        assert!(matches!(
            repo_write,
            GateDecision::Deny {
                step: GateStep::Permission,
                ..
            }
        ));

        let scratch_write = judge.evaluate(
            "file",
            &json!({ "queries": [{ "type": "write", "path": scratch.join("out.md").to_string_lossy(), "content": "ok" }] }),
            |_| None,
        );
        assert_eq!(scratch_write, GateDecision::Allow);

        let doc_write = judge.evaluate(
            "file",
            &json!({ "queries": [{ "type": "write", "path": ".octocode/agent/audit/findings.md", "content": "ok" }] }),
            |_| None,
        );
        assert_eq!(doc_write, GateDecision::Allow);

        // 3. Loop guard triggers on 3rd identical call
        assert_eq!(
            judge.evaluate("read", &json!({ "path": "README.md" }), |_| None),
            GateDecision::Allow
        );
        assert_eq!(
            judge.evaluate("read", &json!({ "path": "README.md" }), |_| None),
            GateDecision::Allow
        );
        assert!(matches!(
            judge.evaluate("read", &json!({ "path": "README.md" }), |_| None),
            GateDecision::Deny {
                step: GateStep::Loop,
                ..
            }
        ));
    }

    #[test]
    fn file_guard_enforces_allowed_write_roots_including_symlinks_and_parent_traversal() {
        let base = tempdir().unwrap();
        let wt = base.path().join("wt");
        let sibling = base.path().join("wt-evil");
        let outside = base.path().join("outside");
        let scratch = base.path().join("scratch");
        fs::create_dir_all(&wt).unwrap();
        fs::create_dir_all(&sibling).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::create_dir_all(&scratch).unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, wt.join("escape-link")).unwrap();

        let guard = FileGuard::new(&wt).with_allowed_write_roots([&wt, &scratch]);

        assert!(
            guard
                .inspect_mutation(
                    &wt.join("src/new.rs"),
                    FileMutationMode::Write,
                    "src/new.rs"
                )
                .is_ok()
        );
        assert!(
            guard
                .inspect_mutation(
                    &scratch.join("note.md"),
                    FileMutationMode::Write,
                    "note.md"
                )
                .is_ok()
        );

        let err_parent = guard
            .inspect_mutation(
                std::path::Path::new("../outside/secret.txt"),
                FileMutationMode::Write,
                "../outside/secret.txt",
            )
            .unwrap_err();
        assert!(err_parent.contains("Refused write outside isolated worktree root"));

        let err_nested = guard
            .inspect_mutation(
                std::path::Path::new("nonexistent/../../outside/secret.txt"),
                FileMutationMode::Write,
                "nonexistent/../../outside/secret.txt",
            )
            .unwrap_err();
        assert!(err_nested.contains("Refused write outside isolated worktree root"));

        let err_sibling = guard
            .inspect_mutation(
                &sibling.join("evil.txt"),
                FileMutationMode::Write,
                "wt-evil/evil.txt",
            )
            .unwrap_err();
        assert!(err_sibling.contains("Refused write outside isolated worktree root"));

        #[cfg(unix)]
        {
            let err_symlink = guard
                .inspect_mutation(
                    std::path::Path::new("escape-link/pwn.txt"),
                    FileMutationMode::Write,
                    "escape-link/pwn.txt",
                )
                .unwrap_err();
            assert!(err_symlink.contains("Refused write outside isolated worktree root"));
        }
    }

    #[test]
    fn gate_judge_asks_host_for_non_isolated_pooled_writers_only() {
        let dir = tempdir().unwrap();
        let shared_writer_lease = RunCapabilityLease {
            run_id: "r-shared".to_owned(),
            agent_id: "imp-shared".to_owned(),
            cwd: dir.path().to_string_lossy().into_owned(),
            read_only: false,
            lean: false,
            hooks: "off".to_owned(),
            permission_mode: "full".to_owned(),
            permission_grants: vec![],
            local_research_preauthorized: true,
            allowed_scratch_roots: vec![],
            allowed_write_roots: vec![],
        };
        let mut shared_judge = GateJudge::new(shared_writer_lease, false);
        assert_eq!(
            shared_judge.evaluate("read", &json!({ "path": "a.rs" }), |_| None),
            GateDecision::Allow
        );
        assert!(matches!(
            shared_judge.evaluate(
                "file",
                &json!({ "queries": [{ "type": "write", "path": "a.rs", "content": "x" }] }),
                |_| None
            ),
            GateDecision::AskHost {
                execute_on_host: false,
                ..
            }
        ));
        assert!(matches!(
            shared_judge.evaluate("bash", &json!({ "command": "echo hi" }), |_| None),
            GateDecision::AskHost {
                execute_on_host: false,
                ..
            }
        ));

        let isolated_writer_lease = RunCapabilityLease {
            run_id: "r-iso".to_owned(),
            agent_id: "imp-iso".to_owned(),
            cwd: dir.path().to_string_lossy().into_owned(),
            read_only: false,
            lean: false,
            hooks: "off".to_owned(),
            permission_mode: "full".to_owned(),
            permission_grants: vec![],
            local_research_preauthorized: true,
            allowed_scratch_roots: vec![],
            allowed_write_roots: vec![dir.path().to_string_lossy().into_owned()],
        };
        let mut iso_judge = GateJudge::new(isolated_writer_lease, false);
        assert_eq!(
            iso_judge.evaluate(
                "file",
                &json!({ "queries": [{ "type": "write", "path": "a.rs", "content": "x" }] }),
                |_| None
            ),
            GateDecision::Allow
        );
        assert_eq!(
            iso_judge.evaluate("bash", &json!({ "command": "echo hi" }), |_| None),
            GateDecision::Allow
        );
    }

    #[test]
    fn scrubs_api_keys_and_bearer_headers() {
        let raw = "Key=sk-ant-api03-abcdefghijklmnopqrstuvwx and Authorization: Bearer supersecrettoken1234567890";
        let scrubbed = scrub_secrets(raw);
        assert!(!scrubbed.contains("abcdefghijklmnopqrstuvwx"));
        assert!(!scrubbed.contains("supersecrettoken1234567890"));
        assert!(scrubbed.contains("[REDACTED]"));
    }
}
