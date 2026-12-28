//! Mirror of TypeScript `host.widgets` structured built-in status widget contracts
//! (`packages/contracts/src/terminal-host.ts`).

use serde::{Deserialize, Serialize};

/// One queued delivery message shown above the editor (`octocode-queued`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DeliveryItem {
    pub label: String,
    pub preview: String,
}

/// Structured `octocode-queued` delivery widget payload.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct DeliveryWidget {
    pub items: Vec<DeliveryItem>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more: Option<u32>,
}

/// State of one row in the below-editor `octocode-agents` widget.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentRowState {
    Running,
    Waiting,
    #[default]
    Pending,
    Done,
    Failed,
    Stopped,
}

/// One row in the structured `octocode-agents` widget.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentRow {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub state: AgentRowState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub sublines: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub started_at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clickable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line_index: Option<u32>,
}

/// Structured `octocode-agents` widget payload.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AgentsWidget {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub header: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub totals: Option<String>,
    pub rows: Vec<AgentRow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub more: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub footer: Option<String>,
}

/// `host.widgets` frame payload carrying structured built-in status widgets.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct HostWidgets {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agents: Option<AgentsWidget>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<DeliveryWidget>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn host_widgets_defaults_absent_fields_and_round_trips_ts_wire_shape()
    -> Result<(), serde_json::Error> {
        let empty: HostWidgets = serde_json::from_value(json!({}))?;
        assert_eq!(empty, HostWidgets::default());

        let wire = json!({
            "agents": {
                "header": "Agents 2 active",
                "totals": "30k tok",
                "rows": [
                    {
                        "id": "wily-hare",
                        "prefix": "├─ ",
                        "name": "wily-hare",
                        "role": "implementer",
                        "state": "running",
                        "detail": "editing decor.rs",
                        "sublines": ["running cargo test"],
                        "startedAt": 1_700_000_000_000.0,
                        "clickable": true,
                        "lineIndex": 1
                    },
                    {
                        "id": "job-1",
                        "name": "cargo test",
                        "state": "done",
                        "durationMs": 4200.0
                    }
                ],
                "more": 2,
                "footer": "1 peer"
            },
            "delivery": {
                "items": [
                    { "label": "report", "preview": "wily-hare finished" }
                ],
                "more": 1
            }
        });

        let decoded: HostWidgets = serde_json::from_value(wire)?;
        let agents = decoded.agents.as_ref().expect("agents present");
        assert_eq!(agents.rows.len(), 2);
        assert_eq!(agents.rows[0].state, AgentRowState::Running);
        assert_eq!(agents.rows[0].started_at, Some(1_700_000_000_000.0));
        assert_eq!(agents.rows[1].state, AgentRowState::Done);
        assert_eq!(agents.more, Some(2));
        assert_eq!(agents.totals.as_deref(), Some("30k tok"));

        let delivery = decoded.delivery.as_ref().expect("delivery present");
        assert_eq!(delivery.items.len(), 1);
        assert_eq!(delivery.items[0].label, "report");
        assert_eq!(delivery.more, Some(1));

        let reencoded = serde_json::to_value(&decoded)?;
        let reparsed: HostWidgets = serde_json::from_value(reencoded)?;
        assert_eq!(reparsed, decoded);
        Ok(())
    }
}
