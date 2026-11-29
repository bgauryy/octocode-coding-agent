Read when placing, registering, refreshing, disabling or removing custom capabilities.

# Discovery and lifecycle

Resolve the selected workspace and effective configuration home before proposing paths. Workspace scope is the default for repository-specific work; global scope needs the user's approval because other workspaces can consume it.

| Artifact         | Workspace                                              | Global default                               |
| ---------------- | ------------------------------------------------------ | -------------------------------------------- |
| Server source    | `<workspace>/.octocode/mcp/<server-folder>/`           | `~/.octocode/mcp/<server-folder>/`           |
| Skill entry      | `<workspace>/.octocode/skills/<skill-folder>/SKILL.md` | `~/.octocode/skills/<skill-folder>/SKILL.md` |
| Agent assignment | `<workspace>/.octocode/harness.json`                   | `harness.json` beside the user settings      |

With OCTOCODE_HOME set, use its `mcp/` and `skills/` children without appending another `.octocode`. Inspect OCTOCODE_CODING_AGENT_DIR and the host's effective configuration destinations too. Preserve legacy skills in `~/.octocode/octocodecode/skills`; report name collisions and the canonical file that wins. Do not migrate, overwrite or delete a legacy copy without approval.

## Apply only approved actions

- **Skills:** standard folders are discovered at startup or `/reload`. Review and approve new/changed content in `/security`, then verify its availability in `/harness list skills` and the active skill catalog. A listed file, an approved file and a loaded skill are different states.
- **User controls:** keep disabled resources visible in management inventory. Find the exact id with `/settings list skill` or `/settings list mcp`, then use `/settings disable <id>` or `/settings enable <id>`. Add `--local` for a workspace change; core skills such as octocode-custom-harness switch globally. `/mcp` → server → Tools can hide one tool. The web Settings page exposes skill/server switches under Harness and per-tool pins under Tools; select the approved scope. Do not re-enable a disabled resource just to complete a workflow.
- **MCP:** a source folder does not register a server. Use the supported Add MCP surface or `octocode mcp add`; check its current help, use `--local` for workspace scope and run it from that workspace. The command owns the registration file: never write it by hand. A saved definition is disabled and unassigned by default. Preserve unrelated entries and control-only overrides.
- **Assignment:** which agent runs a server is `agents.<id>.mcp` (`servers`, or `tools` for named tools; `defer` for deferred roles) in the `harness.json` of the approved scope, which also holds `agents.<id>.skills.list` and `preload`, `tools`, `model` and `thinking`. A workspace file counts only in a trusted folder and wins over the global one. Edit only the entry of the agent in the approved proposal; a hand edit is validated on the next session start and a malformed file is ignored whole. Show the result with `octocode configuration get agent:<id>`.
- **Activation:** registration does not grant trust, enablement or agent assignment. Use `/reload`, `/security`, `/harness mcp` and the server's Tools page as needed under the user's approved scope. Prefer the host's configuration tool when available; its approval checks still apply.
- **Refresh:** reload at a safe idle boundary after approved additions, edits, renames, disables or removals. Verify the catalog, descriptions, canonical paths and MCP tools/list again. Restart only the changed server when its code requires it and that restart is approved. Do not promise filesystem watching or hot discovery that the installed host does not provide.
- **Effective time:** skill changes require `/reload`. A server switch through a live terminal MCP owner applies immediately; file-only and web daemon switches affect a new session. MCP tool pins apply from the next session; hiding one does not revoke an already running call. Report saved and active state separately and use an approved live server stop when immediate shutdown is needed.
- **Future agents:** new sessions must discover the persisted resource; new children inherit the parent's refreshed skill snapshot and need explicit MCP assignment. Existing children keep their captured skill inventory. Do not force new code or instructions into running children; coordinate their completion or an approved restart.
- **Removal:** identify running consumers, then disable/unassign and stop the owned server before unregistering or deleting approved files. Refresh and verify the advertised tools are gone and calls are rejected; check whether a lower-precedence skill now wins. Retain rollback material and user data within the agreed scope.

Verify from a nested workspace directory when that matters: skill ancestor discovery and MCP configuration lookup need not use identical roots. A shell command in a separate process cannot prove the active session refreshed. Report saved source/configuration, catalog availability, enabled/disabled state and any required reload separately, using the same capability id and approved scope across command and web controls. If the interface cannot reload, explain the exact remaining user step and report the change as saved, not active.
