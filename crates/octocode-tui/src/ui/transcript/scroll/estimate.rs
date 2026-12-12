//! A Fenwick tree keeps estimated row totals and changed cell heights logarithmic in session length.

use super::Pos;

#[derive(Debug, Clone, Default)]
pub struct Estimate {
    spans: Vec<usize>,
    tree: Vec<usize>,
    pub header: usize,
}

impl Estimate {
    pub fn new(heights: &[usize], gaps: &[bool], header: usize) -> Self {
        let spans: Vec<_> = heights
            .iter()
            .zip(gaps)
            .map(|(height, gap)| {
                if *height > 0 {
                    height + usize::from(*gap)
                } else {
                    0
                }
            })
            .collect();
        let mut tree = vec![0; spans.len() + 1];
        for (i, value) in spans.iter().enumerate() {
            let at = i + 1;
            tree[at] += value;
            let parent = at + (at.isolate_lowest_one());
            if parent < tree.len() {
                tree[parent] += tree[at];
            }
        }
        Self {
            spans,
            tree,
            header,
        }
    }

    fn prefix(&self, mut end: usize) -> usize {
        let mut total = 0;
        while end > 0 {
            total += self.tree[end];
            end &= end - 1;
        }
        total
    }

    pub fn patch(&mut self, idx: usize, height: usize, gap: bool) -> bool {
        let Some(old) = self.spans.get_mut(idx) else {
            return false;
        };
        let span = if height > 0 {
            height + usize::from(gap)
        } else {
            0
        };
        if span == *old {
            return false;
        }
        let previous = *old;
        *old = span;
        let mut at = idx + 1;
        while at < self.tree.len() {
            self.tree[at] = self.tree[at] - previous + span;
            at += at.isolate_lowest_one();
        }
        true
    }

    pub fn total(&self) -> usize {
        (self.header + self.prefix(self.spans.len()))
            .saturating_sub(usize::from(!self.spans.is_empty()))
    }

    pub fn row_of(&self, pos: Pos) -> usize {
        let before = self.prefix(pos.idx.min(self.spans.len()));
        let row = i64::try_from(self.header + before).unwrap_or(i64::MAX / 4) + pos.off;
        usize::try_from(row.max(0)).unwrap_or(0)
    }

    pub fn pos_of(&self, row: usize) -> Pos {
        let count = self.spans.len();
        if count == 0 || row < self.header {
            return Pos {
                idx: 0,
                off: -i64::try_from(self.header.saturating_sub(row)).unwrap_or(0),
            };
        }
        let x = row - self.header;
        let (mut index, mut sum) = (0usize, 0usize);
        let mut step = count.next_power_of_two();
        while step > 0 {
            let next = index + step;
            if next <= count && sum + self.tree[next] <= x {
                sum += self.tree[next];
                index = next;
            }
            step >>= 1;
        }
        let idx = index.min(count - 1);
        let before = if index == count {
            self.prefix(idx)
        } else {
            sum
        };
        Pos {
            idx,
            off: i64::try_from(x - before).unwrap_or(0),
        }
    }
}
