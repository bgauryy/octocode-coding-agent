//! Native Rust tool implementations (`read`, `search`, `file` + Codex `apply_patch`,
//! and contained `bash` with `ShellSemaphore`).

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]
#![deny(clippy::print_stdout, clippy::print_stderr)]

pub mod bash_tool;
pub mod file_tool;
pub mod read_search;

use crate::bash_tool::{ShellSemaphore, execute_bash};
use crate::file_tool::execute_file;
use crate::read_search::{ToolExecutionOutput, execute_read, execute_search};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_contracts::messages::ToolDeclaration;
use octocode_core_policy::file_guard::FileGuard;
use serde_json::{Value, json};
use std::path::Path;

/// Canonical declarations for the 4 core native Rust tools when not overridden by the host.
#[must_use]
pub fn default_native_tool_declarations(read_only: bool) -> Vec<ToolDeclaration> {
    let mut decls = vec![
        ToolDeclaration {
            name: "read".to_owned(),
            description: "Read UTF-8 file lines with 1-based `offset` and `limit`.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "offset": { "type": "integer", "minimum": 1 },
                    "limit": { "type": "integer", "minimum": 1, "maximum": 2000 }
                },
                "required": ["path"]
            }),
            read_only_hint: true,
        },
        ToolDeclaration {
            name: "search".to_owned(),
            description: "Fast .gitignore-aware regex search across workspace files.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "pattern": { "type": "string" },
                    "path": { "type": "string" },
                    "extension": { "type": "string" },
                    "caseInsensitive": { "type": "boolean" },
                    "maxResults": { "type": "integer", "minimum": 1, "maximum": 500 }
                },
                "required": ["pattern"]
            }),
            read_only_hint: true,
        },
        ToolDeclaration {
            name: "bash".to_owned(),
            description: "Execute a shell command inside a contained process group.".to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "command": { "type": "string" },
                    "timeout": { "type": "integer", "minimum": 1 }
                },
                "required": ["command"]
            }),
            read_only_hint: false,
        },
    ];
    if !read_only {
        decls.push(ToolDeclaration {
            name: "file".to_owned(),
            description:
                "Atomically apply `queries` (`write`, `edit`, `delete`) or a Codex `patch`."
                    .to_owned(),
            parameters: json!({
                "type": "object",
                "properties": {
                    "queries": { "type": "array" },
                    "patch": { "type": "string" }
                }
            }),
            read_only_hint: false,
        });
    }
    decls
}

/// Dispatch a native tool call (`read`, `search`, `file`, `bash`) in Rust.
pub async fn execute_native_tool(
    tool_name: &str,
    input: &Value,
    cwd: &Path,
    guard: &mut FileGuard,
    shell_semaphore: &ShellSemaphore,
    cancel: &Cancellation,
) -> Option<ToolExecutionOutput> {
    match tool_name {
        "read" => Some(execute_read(input, cwd, guard)),
        "search" => Some(execute_search(input, cwd)),
        "file" => Some(execute_file(input, guard)),
        "bash" => Some(execute_bash(input, cwd, shell_semaphore, guard, cancel).await),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use crate::bash_tool::{ShellSemaphore, execute_bash};
    use crate::file_tool::execute_file;
    use crate::read_search::{execute_read, execute_search};
    use octocode_core_ai::cancellation::Cancellation;
    use octocode_core_policy::file_guard::FileGuard;
    use serde_json::json;
    use std::fs;
    use std::time::Duration;
    use tempfile::tempdir;

    #[test]
    fn read_credits_file_guard_and_supports_queries_plus_codex_apply_patch() {
        let dir = tempdir().unwrap();
        let mut guard = FileGuard::new(dir.path());

        let hello = dir.path().join("src/hello.ts");
        fs::create_dir_all(hello.parent().unwrap()).unwrap();
        fs::write(&hello, "export const x = 1;\nexport const y = 2;\n").unwrap();

        // Overwrite before reading -> refused by FileGuard!
        let denied = execute_file(
            &json!({
                "queries": [{ "type": "write", "path": "src/hello.ts", "content": "replaced\n" }]
            }),
            &mut guard,
        );
        assert!(denied.is_error);
        assert!(denied.content.contains("was not read in this session"));

        // `read` credits `FileGuard` automatically
        let read_out = execute_read(&json!({ "path": "src/hello.ts" }), dir.path(), &mut guard);
        assert!(!read_out.is_error);
        assert!(read_out.content.contains("1: export const x = 1;"));

        // Codex `apply_patch` updates `src/hello.ts` and adds `src/added.ts`
        let patch = "\
*** Begin Patch
*** Update File: src/hello.ts
@@
 export const x = 1;
-export const y = 2;
+export const y = 42;
*** Add File: src/added.ts
+export const z = 99;
*** End Patch";
        let patched = execute_file(&json!({ "patch": patch }), &mut guard);
        assert!(!patched.is_error, "{}", patched.content);
        assert_eq!(
            fs::read_to_string(&hello).unwrap(),
            "export const x = 1;\nexport const y = 42;\n"
        );
        assert_eq!(
            fs::read_to_string(dir.path().join("src/added.ts")).unwrap(),
            "export const z = 99;\n"
        );

        // `search` finds `z = 99`
        let found = execute_search(&json!({ "pattern": "z\\s*=\\s*99" }), dir.path());
        assert!(!found.is_error);
        assert!(found.content.contains("src/added.ts:1:"));
    }

    #[tokio::test]
    async fn bash_kills_process_group_on_cancel_and_scrubs_secrets() {
        let dir = tempdir().unwrap();
        let mut guard = FileGuard::new(dir.path());
        let sem = ShellSemaphore::new(2);

        let ok = execute_bash(
            &json!({ "command": "echo sk-ant-api03-secretvalue1234567890" }),
            dir.path(),
            &sem,
            &mut guard,
            &Cancellation::new(),
        )
        .await;
        assert!(!ok.is_error);
        assert!(ok.content.contains("[REDACTED]"));
        assert!(!ok.content.contains("secretvalue1234567890"));

        let cancel = Cancellation::new();
        let cancel_trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(40)).await;
            cancel_trigger.cancel();
        });
        let aborted = execute_bash(
            &json!({ "command": "sleep 30" }),
            dir.path(),
            &sem,
            &mut guard,
            &cancel,
        )
        .await;
        assert!(aborted.is_error);
        assert_eq!(aborted.details.unwrap()["cancelled"], true);
    }

    #[test]
    fn codex_patch_move_to_validates_both_paths_and_updates_file_guard() {
        use octocode_core_policy::file_guard::FileMutationMode;

        let dir = tempdir().unwrap();
        let mut guard = FileGuard::new(dir.path());
        let src = dir.path().join("src/old.ts");
        let existing_unread = dir.path().join("src/conflict.ts");
        fs::create_dir_all(src.parent().unwrap()).unwrap();
        fs::write(&src, "export const v = 1;\n").unwrap();
        fs::write(&existing_unread, "unread existing target\n").unwrap();

        let _ = execute_read(&json!({ "path": "src/old.ts" }), dir.path(), &mut guard);

        // Moving onto an existing unread destination must be refused by FileGuard!
        let conflict_patch = "\
*** Begin Patch
*** Update File: src/old.ts
*** Move to: src/conflict.ts
@@
-export const v = 1;
+export const v = 2;
*** End Patch";
        let refused = execute_file(&json!({ "patch": conflict_patch }), &mut guard);
        assert!(refused.is_error);
        assert!(src.exists());

        // Moving to a fresh destination atomically writes dest, deletes src, and updates FileGuard!
        let move_patch = "\
*** Begin Patch
*** Update File: src/old.ts
*** Move to: src/renamed/new.ts
@@
-export const v = 1;
+export const v = 2;
*** End Patch";
        let moved = execute_file(&json!({ "patch": move_patch }), &mut guard);
        assert!(!moved.is_error, "{}", moved.content);
        assert!(!src.exists());
        let dest = dir.path().join("src/renamed/new.ts");
        assert_eq!(fs::read_to_string(&dest).unwrap(), "export const v = 2;\n");

        // Destination is now known to FileGuard (subsequent overwrite succeeds without re-read)
        assert!(
            guard
                .inspect_mutation(&dest, FileMutationMode::Write, "src/renamed/new.ts")
                .is_ok()
        );
        // Recreating old.ts behind FileGuard's back must require a fresh read because old.ts was forgotten!
        fs::write(&src, "recreated externally\n").unwrap();
        assert!(
            guard
                .inspect_mutation(&src, FileMutationMode::Write, "src/old.ts")
                .is_err()
        );
    }

    #[tokio::test]
    async fn bash_cat_credits_file_guard_only_when_stdout_not_truncated() {
        use octocode_core_policy::file_guard::FileMutationMode;

        let dir = tempdir().unwrap();
        let sem = ShellSemaphore::new(2);
        let mut guard = FileGuard::new(dir.path());

        let small = dir.path().join("small.txt");
        fs::write(&small, "small content\n").unwrap();
        let small_out = execute_bash(
            &json!({ "command": "cat small.txt" }),
            dir.path(),
            &sem,
            &mut guard,
            &Cancellation::new(),
        )
        .await;
        assert!(!small_out.is_error);
        assert!(
            guard
                .inspect_mutation(&small, FileMutationMode::Write, "small.txt")
                .is_ok()
        );

        let huge = dir.path().join("huge.txt");
        fs::write(&huge, "0123456789abcdef\n".repeat(12_000)).unwrap(); // > 128 KiB
        let huge_out = execute_bash(
            &json!({ "command": "cat huge.txt" }),
            dir.path(),
            &sem,
            &mut guard,
            &Cancellation::new(),
        )
        .await;
        assert!(!huge_out.is_error);
        assert_eq!(huge_out.details.unwrap()["truncated"], true);
        // Truncated `cat` MUST NOT credit whole-file read!
        assert!(
            guard
                .inspect_mutation(&huge, FileMutationMode::Write, "huge.txt")
                .is_err()
        );
    }
}
