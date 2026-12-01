//! 8-step `GATE_STEPS` judge (`packages/coding-agent/src/octocode/permission/judge.ts`).

use crate::provenance::ProvenanceTracker;
use crate::read_only::check_read_only_call;
use octocode_core_contracts::rpc::RunCapabilityLease;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// Default repeat ceiling before an identical `(tool_name, canonical_args)` call is refused.
pub const DEFAULT_MAX_IDENTICAL_CALLS: u32 = 6;

/// Ordered gate steps matching TypeScript `GATE_STEPS` in `permission/judge.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateStep {
    Loop,
    PlanMode,
    GitState,
    Reservation,
    Metadata,
    PreToolUse,
    PlanRecheck,
    Permission,
}

/// Synchronous policy verdict for a candidate tool call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GateDecision {
    Allow,
    Deny {
        step: GateStep,
        reason: String,
    },
    AskHost {
        step: GateStep,
        reason: String,
        execute_on_host: bool,
    },
}

const CLOUD_METADATA_HOSTS: &[&str] = &[
    "169.254.169.254",
    "metadata.google.internal",
    "metadata.goog",
    "100.100.100.200",
    "fd00:ec2::254",
];

fn canonical_signature(tool_name: &str, input: &Value) -> String {
    let normalized = sort_json(input);
    format!("{tool_name}\n{normalized}")
}

fn sort_json(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut sorted: BTreeMap<String, Value> = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.clone(), sort_json(v));
            }
            let mut out = serde_json::Map::with_capacity(sorted.len());
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(sort_json).collect()),
        other => other.clone(),
    }
}

fn hits_cloud_metadata(input: &Value) -> Option<&'static str> {
    let serialized = input.to_string().to_ascii_lowercase();
    CLOUD_METADATA_HOSTS
        .iter()
        .copied()
        .find(|host| serialized.contains(host))
}

fn is_local_read_tool(tool_name: &str) -> bool {
    matches!(tool_name, "read" | "search")
}

fn is_native_executable_tool(tool_name: &str) -> bool {
    matches!(tool_name, "read" | "search" | "file" | "bash")
}

/// Stateful per-agent policy judge running the 8-step `GATE_STEPS` order.
#[derive(Clone, Debug)]
pub struct GateJudge {
    lease: RunCapabilityLease,
    cwd: PathBuf,
    scratch_roots: Vec<PathBuf>,
    plan_mode: bool,
    max_identical_calls: u32,
    call_counts: BTreeMap<String, u32>,
    provenance: ProvenanceTracker,
}

impl GateJudge {
    #[must_use]
    pub fn new(lease: RunCapabilityLease, plan_mode: bool) -> Self {
        let cwd = PathBuf::from(&lease.cwd);
        let scratch_roots = lease
            .allowed_scratch_roots
            .iter()
            .map(PathBuf::from)
            .collect();
        Self {
            lease,
            cwd,
            scratch_roots,
            plan_mode,
            max_identical_calls: DEFAULT_MAX_IDENTICAL_CALLS,
            call_counts: BTreeMap::new(),
            provenance: ProvenanceTracker::new(),
        }
    }

    pub fn set_max_identical_calls(&mut self, limit: u32) {
        self.max_identical_calls = limit.max(1);
    }

    #[must_use]
    pub const fn provenance(&self) -> &ProvenanceTracker {
        &self.provenance
    }

    pub fn provenance_mut(&mut self) -> &mut ProvenanceTracker {
        &mut self.provenance
    }

    #[must_use]
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    /// Whether `tool_name` can be started speculatively while the assistant turn is still streaming.
    #[must_use]
    pub fn can_early_start(&self, tool_name: &str, read_only_hint: bool) -> bool {
        if !read_only_hint || !is_local_read_tool(tool_name) {
            return false;
        }
        if self.plan_mode || self.lease.hooks != "off" && !self.lease.hooks.is_empty() {
            return false;
        }
        self.lease.local_research_preauthorized || self.lease.permission_mode == "full"
    }

    /// Evaluate all 8 `GATE_STEPS` in strict order for `(tool_name, input)`.
    pub fn evaluate<F>(&mut self, tool_name: &str, input: &Value, reserved_by: F) -> GateDecision
    where
        F: Fn(&str) -> Option<String>,
    {
        // Step 1: Loop guard
        let sig = canonical_signature(tool_name, input);
        let count = self
            .call_counts
            .entry(sig)
            .and_modify(|c| *c = c.saturating_add(1))
            .or_insert(1);
        if *count > self.max_identical_calls {
            return GateDecision::Deny {
                step: GateStep::Loop,
                reason: format!(
                    "Loop guard: `{tool_name}` was called {count} times with identical arguments; try a different approach or report what is blocked."
                ),
            };
        }

        // Step 2: Plan mode
        if self.plan_mode && matches!(tool_name, "file" | "bash" | "memory") {
            return GateDecision::Deny {
                step: GateStep::PlanMode,
                reason: format!(
                    "Plan mode is active: `{tool_name}` mutations are blocked while planning."
                ),
            };
        }

        // Step 3: Git-state protection for shared-tree subagents
        if !self.lease.agent_id.is_empty() && tool_name == "bash" {
            let cmd = input.get("command").and_then(Value::as_str).unwrap_or("");
            if cmd.contains("git reset --hard")
                || cmd.contains("git clean -f")
                || cmd.contains("git checkout -- ")
            {
                return GateDecision::Deny {
                    step: GateStep::GitState,
                    reason: "Shared worktree protection: subagents may not discard uncommitted git work.".to_owned(),
                };
            }
        }

        // Step 4: Team file reservations
        if tool_name == "file"
            && let Some(queries) = input.get("queries").and_then(Value::as_array)
        {
            for q in queries {
                if let Some(p) = q.get("path").and_then(Value::as_str)
                    && let Some(holder) = reserved_by(p)
                {
                    return GateDecision::Deny {
                        step: GateStep::Reservation,
                        reason: format!("Path `{p}` is reserved by {holder}."),
                    };
                }
            }
        }

        // Step 5: Cloud metadata SSRF check (unconditional across all modes)
        if let Some(host) = hits_cloud_metadata(input) {
            return GateDecision::Deny {
                step: GateStep::Metadata,
                reason: format!(
                    "Cloud metadata address `{host}` is blocked in every mode to prevent credential exfiltration."
                ),
            };
        }

        // Step 6 & 7: PreToolUse hooks -> delegate to host when hooks are active
        if !self.lease.hooks.is_empty() && self.lease.hooks != "off" {
            return GateDecision::AskHost {
                step: GateStep::PreToolUse,
                reason: "PreToolUse hooks active on host".to_owned(),
                execute_on_host: !is_native_executable_tool(tool_name),
            };
        }

        // Step 8: Permission table (read-only role -> provenance -> host/native execution)
        if self.lease.read_only
            && let Some(reason) =
                check_read_only_call(tool_name, input, &self.cwd, &self.scratch_roots)
        {
            return GateDecision::Deny {
                step: GateStep::Permission,
                reason,
            };
        }

        if let Some(why) = self.provenance.check_escalation(tool_name)
            && self.lease.permission_mode != "full"
        {
            return GateDecision::AskHost {
                step: GateStep::Permission,
                reason: why,
                execute_on_host: !is_native_executable_tool(tool_name),
            };
        }

        if !is_native_executable_tool(tool_name) {
            return GateDecision::AskHost {
                step: GateStep::Permission,
                reason: format!("Delegate host tool `{tool_name}`"),
                execute_on_host: true,
            };
        }

        if is_local_read_tool(tool_name)
            && (self.lease.local_research_preauthorized || self.lease.permission_mode == "full")
        {
            return GateDecision::Allow;
        }

        // Non-isolated pooled subagent writers must check the host gate on mutating/shell calls
        // so plan-mode refusals, loop guards, and team peer reservations are enforced before disk writes.
        if !self.lease.agent_id.is_empty()
            && !self.lease.read_only
            && self.lease.allowed_write_roots.is_empty()
            && matches!(tool_name, "file" | "bash")
        {
            return GateDecision::AskHost {
                step: GateStep::Reservation,
                reason: format!(
                    "Shared-checkout pooled writer requires host gate check for `{tool_name}`"
                ),
                execute_on_host: false,
            };
        }

        if self.lease.permission_mode == "full" || self.lease.permission_mode.is_empty() {
            return GateDecision::Allow;
        }

        GateDecision::AskHost {
            step: GateStep::Permission,
            reason: format!(
                "Permission mode `{}` requires approval for `{tool_name}`",
                self.lease.permission_mode
            ),
            execute_on_host: false,
        }
    }
}
