//! The plain data inside the rich display blocks (tables, trees, charts, canvases) as the host sends it. `ui/rich/`
//! draws them.

use serde::Deserialize;

use super::{Tone, UiState};

/// Column alignment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Align {
    #[default]
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct TreeNode {
    pub label: String,
    pub detail: Option<String>,
    pub state: Option<UiState>,
    pub tone: Option<Tone>,
    /// Hides the children (static form; the interactive form starts closed).
    pub collapsed: bool,
    pub children: Vec<Self>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChartKind {
    #[default]
    Line,
    Scatter,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct Series {
    pub name: String,
    pub points: Vec<(f64, f64)>,
    pub tone: Option<Tone>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct AxisSpec {
    pub title: Option<String>,
    pub bounds: Option<[f64; 2]>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct BarData {
    pub label: String,
    pub value: u64,
    pub tone: Option<Tone>,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct BarGroupData {
    pub label: Option<String>,
    pub bars: Vec<BarData>,
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "shape", rename_all = "camelCase")]
pub enum Shape {
    Points {
        points: Vec<(f64, f64)>,
        #[serde(default)]
        tone: Option<Tone>,
    },
    Line {
        x1: f64,
        y1: f64,
        x2: f64,
        y2: f64,
        #[serde(default)]
        tone: Option<Tone>,
    },
    Rectangle {
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        #[serde(default)]
        tone: Option<Tone>,
    },
    Circle {
        x: f64,
        y: f64,
        radius: f64,
        #[serde(default)]
        tone: Option<Tone>,
    },
    Text {
        x: f64,
        y: f64,
        text: String,
        #[serde(default)]
        tone: Option<Tone>,
    },
}
