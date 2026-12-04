//! The sequence-diagram model.

use std::collections::HashMap;

use super::graph::{MAX_EDGES, MAX_NODES};

pub(super) const MAX_SEQ_ITEMS: usize = MAX_EDGES;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum SeqHead {
    Arrow,
    Cross,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum NoteAnchor {
    Over { from: usize, to: usize },
    Left { at: usize },
    Right { at: usize },
}

#[derive(Debug, Clone)]
pub(super) enum SeqItem {
    Message {
        from: usize,
        to: usize,
        text: Option<String>,
        dashed: bool,
        head: SeqHead,
    },
    Note {
        anchor: NoteAnchor,
        text: String,
    },
    Divider {
        text: String,
    },
}

#[derive(Debug, Default)]
pub(super) struct Sequence {
    pub labels: Vec<String>,
    pub index: HashMap<String, usize>,
    pub items: Vec<SeqItem>,
}

impl Sequence {
    pub fn participant(&mut self, id: &str, label: Option<&str>) -> Option<usize> {
        if let Some(&existing) = self.index.get(id) {
            if let Some(label) = label {
                self.labels[existing] = label.to_string();
            }
            return Some(existing);
        }
        if self.labels.len() >= MAX_NODES {
            return None;
        }
        self.index.insert(id.to_string(), self.labels.len());
        self.labels.push(label.unwrap_or(id).to_string());
        Some(self.labels.len() - 1)
    }
}
