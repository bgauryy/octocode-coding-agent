//! Mirror of the task callback contracts in `packages/contracts/src/backlogs.ts`.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskCallbacks {
    pub before: Vec<TaskCallback>,
    pub after: Vec<TaskCallback>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TaskCallback {
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed: Option<Receipt>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Receipt {
    pub result: String,
    pub by: String,
    pub at: i64,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Before,
    After,
}
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Todo,
    Ongoing,
    Done,
    Dropped,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Ack {
    pub phase: Phase,
    pub index: usize,
    pub result: String,
    pub by: String,
    pub at: i64,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Facts {
    pub state: State,
    pub next_state: State,
    pub callbacks: TaskCallbacks,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub configure: Option<TaskCallbacks>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ack: Option<Ack>,
}
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Next {
    pub phase: Phase,
    pub index: usize,
    pub prompt: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    pub callbacks: TaskCallbacks,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next: Option<Next>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refusal: Option<String>,
}
