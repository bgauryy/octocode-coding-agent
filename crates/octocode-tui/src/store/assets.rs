//! The bodies fetched with `asset.read` (full texts, image bytes), kept within a byte budget.
//!
//! The budget counts the payloads' data. When an insert goes over it, the entries nothing read since the insert before
//! go first, least recently read first. An entry that was read in between (a cell on screen, a message chain being
//! resolved) stays even when the budget is exceeded: evicting it would only fetch it again at once. An evicted asset
//! is not asked for again by itself; `TranscriptSlice::store_asset` records it and `history.rs` asks again when its
//! cell expands or its image is drawn.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::protocol::AssetPayload;

/// The budget for fetched bodies: 64 MB of payload data.
pub const ASSET_BUDGET_BYTES: usize = 64 * 1024 * 1024;

/// A counter the readers bump through `&self` (the view reads the store without changing it).
#[derive(Debug, Default)]
struct Stamp(AtomicU64);

impl Stamp {
    fn get(&self) -> u64 {
        self.0.load(Ordering::Relaxed)
    }

    fn set(&self, value: u64) {
        self.0.store(value, Ordering::Relaxed);
    }

    fn next(&self) -> u64 {
        self.0.fetch_add(1, Ordering::Relaxed) + 1
    }
}

impl Clone for Stamp {
    fn clone(&self) -> Self {
        Self(AtomicU64::new(self.get()))
    }
}

#[derive(Debug, Clone)]
struct Entry {
    payload: AssetPayload,
    /// The clock value of the last read (or of the insert).
    used: Stamp,
}

/// Fetched bodies by asset id.
#[derive(Debug, Clone)]
pub struct Assets {
    entries: HashMap<String, Entry>,
    bytes: usize,
    budget: usize,
    clock: Stamp,
    /// The clock value of the last insert: entries read after it are in use.
    last_insert: u64,
}

impl Default for Assets {
    fn default() -> Self {
        Self::with_budget(ASSET_BUDGET_BYTES)
    }
}

impl Assets {
    pub fn with_budget(budget: usize) -> Self {
        Self {
            entries: HashMap::new(),
            bytes: 0,
            budget,
            clock: Stamp::default(),
            last_insert: 0,
        }
    }

    /// The payload of `id`, marked as read now.
    pub fn get(&self, id: &str) -> Option<&AssetPayload> {
        let entry = self.entries.get(id)?;
        entry.used.set(self.clock.next());
        Some(&entry.payload)
    }

    /// Whether `id` is held; not a read.
    pub fn contains_key(&self, id: &str) -> bool {
        self.entries.contains_key(id)
    }

    /// The bytes of payload data held.
    #[cfg(test)]
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// Stores `payload` and returns the ids evicted to stay within the budget (never `id` itself).
    pub fn insert(&mut self, id: String, payload: AssetPayload) -> Vec<String> {
        let now = self.clock.next();
        self.bytes += payload.data.len();
        let entry = Entry {
            payload,
            used: Stamp(AtomicU64::new(now)),
        };
        if let Some(replaced) = self.entries.insert(id.clone(), entry) {
            self.bytes -= replaced.payload.data.len();
        }
        let mut evicted = Vec::new();
        if self.bytes > self.budget {
            let mut idle: Vec<(u64, String)> = self
                .entries
                .iter()
                .filter(|(key, entry)| **key != id && entry.used.get() <= self.last_insert)
                .map(|(key, entry)| (entry.used.get(), key.clone()))
                .collect();
            idle.sort();
            for (_, key) in idle {
                if self.bytes <= self.budget {
                    break;
                }
                if let Some(entry) = self.entries.remove(&key) {
                    self.bytes -= entry.payload.data.len();
                    evicted.push(key);
                }
            }
        }
        let hard_cap = self.budget.saturating_mul(2);
        if self.bytes > hard_cap {
            let mut active: Vec<(u64, String)> = self
                .entries
                .iter()
                .filter(|(key, _)| **key != id)
                .map(|(key, entry)| (entry.used.get(), key.clone()))
                .collect();
            active.sort();
            for (_, key) in active {
                if self.bytes <= hard_cap {
                    break;
                }
                if let Some(entry) = self.entries.remove(&key) {
                    self.bytes -= entry.payload.data.len();
                    evicted.push(key);
                }
            }
        }
        self.last_insert = now;
        evicted
    }

    pub fn clear(&mut self) {
        self.entries.clear();
        self.bytes = 0;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::Asset;

    fn payload(id: &str, bytes: usize) -> AssetPayload {
        AssetPayload {
            asset: Asset {
                id: id.to_string(),
                mime_type: "text/plain".to_string(),
                size: bytes as u64,
                revision: None,
                name: None,
            },
            encoding: "utf8".to_string(),
            data: "x".repeat(bytes).into(),
        }
    }

    fn put(assets: &mut Assets, id: &str, bytes: usize) -> Vec<String> {
        assets.insert(id.to_string(), payload(id, bytes))
    }

    #[test]
    fn the_least_recently_read_idle_entries_go_first() {
        let mut assets = Assets::with_budget(100);
        assert!(put(&mut assets, "a", 40).is_empty());
        assert!(put(&mut assets, "b", 40).is_empty());
        assert!(put(&mut assets, "c", 20).is_empty());
        // `a` was read after `b`, then two inserts passed without a read of either.
        assets.get("b");
        assets.get("a");
        assert!(put(&mut assets, "d", 0).is_empty());
        assert_eq!(put(&mut assets, "e", 50), ["c", "b"]);
        assert_eq!(assets.bytes(), 90);
        assert!(assets.contains_key("a") && assets.contains_key("d") && assets.contains_key("e"));
    }

    #[test]
    fn an_entry_read_since_the_last_insert_stays_over_the_budget() {
        let mut assets = Assets::with_budget(100);
        put(&mut assets, "shown", 80);
        assets.get("shown");
        // The cell on screen keeps its body; the new one is never evicted by its own insert.
        assert!(put(&mut assets, "next", 80).is_empty());
        assert_eq!(assets.bytes(), 160);
        // Nothing read `shown` since: the next insert takes it.
        assets.get("next");
        assert_eq!(put(&mut assets, "third", 10), ["shown"]);
        assert_eq!(assets.bytes(), 90);
    }

    #[test]
    fn replacing_an_entry_counts_its_new_size_only() {
        let mut assets = Assets::with_budget(100);
        put(&mut assets, "a", 60);
        assert!(put(&mut assets, "a", 30).is_empty());
        assert_eq!(assets.bytes(), 30);
        assets.clear();
        assert_eq!(assets.bytes(), 0);
        assert!(assets.get("a").is_none());
    }

    #[test]
    fn active_entries_never_exceed_twice_the_budget() {
        let mut assets = Assets::with_budget(100);
        assert!(put(&mut assets, "a", 80).is_empty());
        assets.get("a");
        assert!(put(&mut assets, "b", 80).is_empty());
        // Both existing entries are read after `last_insert`, so idle eviction skips them.
        assets.get("a");
        assets.get("b");
        let evicted = put(&mut assets, "c", 80);
        assert_eq!(evicted, ["a"]);
        assert!(assets.bytes() <= 200);
        assert_eq!(assets.bytes(), 160);
        assert!(!assets.contains_key("a"));
        assert!(assets.contains_key("b"));
        assert!(assets.contains_key("c"));
    }
}
