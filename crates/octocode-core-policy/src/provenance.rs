//! Untrusted content provenance taint tracker (`permission/provenance`).

/// Tracks whether an agent context has ingested untrusted external text and flags
/// high-impact tool calls that require explicit approval or refusal when tainted.
#[derive(Clone, Debug, Default)]
pub struct ProvenanceTracker {
    exposed: bool,
    sources: Vec<String>,
}

impl ProvenanceTracker {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[must_use]
    pub const fn is_exposed(&self) -> bool {
        self.exposed
    }

    #[must_use]
    pub fn sources(&self) -> &[String] {
        &self.sources
    }

    /// Mark the session/child as exposed to untrusted external content.
    pub fn mark_exposed(&mut self, source: impl Into<String>) {
        let src = source.into();
        self.exposed = true;
        if !self.sources.contains(&src) {
            self.sources.push(src);
        }
    }

    /// Observe a completed tool call and mark exposure when the tool fetches external text.
    pub fn observe_tool_result(&mut self, tool_name: &str) {
        if matches!(tool_name, "web" | "web_fetch" | "web_search")
            || tool_name.starts_with("mcp__browser")
            || tool_name.contains("github")
        {
            self.mark_exposed(tool_name.to_owned());
        }
    }

    /// Check whether `tool_name` requires provenance escalation because external text is in context.
    #[must_use]
    pub fn check_escalation(&self, tool_name: &str) -> Option<String> {
        if !self.exposed {
            return None;
        }
        if matches!(tool_name, "bash" | "memory") || tool_name.starts_with("mcp__desktop") {
            let via = self.sources.join(", ");
            return Some(format!(
                "Provenance tripwire: untrusted external content ({via}) is in context before `{tool_name}`."
            ));
        }
        None
    }
}
