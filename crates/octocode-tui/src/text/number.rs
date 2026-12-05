//! Number formats shared by the footer, tool cards and pickers, mirroring `octocode/shared/format.ts` and
//! `packages/common/src/money.ts`.

/// JavaScript's `Math.round`: halves round up.
pub fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// `1 line`, `3 lines`.
pub fn plural<N: Copy + PartialEq + From<u8> + std::fmt::Display>(count: N, noun: &str) -> String {
    if count == N::from(1) {
        format!("{count} {noun}")
    } else {
        format!("{count} {noun}s")
    }
}

/// Filled cells of a `cells`-wide bar for a usage `percent`: any use above 0 fills at least one (`usageCells`).
pub fn usage_cells(percent: f64, cells: usize) -> usize {
    let percent = if percent.is_nan() { 0.0 } else { percent };
    let filled = js_round(js_round(percent) / 100.0 * cells as f64);
    let floor = usize::from(percent > 0.0);
    (filled.max(0.0) as usize).max(floor).min(cells)
}

/// `formatTokens`: `999`, `12.4k`, `250k`, `1.2M`.
pub fn format_tokens(count: u64) -> String {
    fn short(value: f64, unit: &str) -> String {
        if value < 100.0 {
            let text = format!("{value:.1}");
            let text = text.strip_suffix(".0").unwrap_or(&text).to_string();
            format!("{text}{unit}")
        } else {
            format!("{}{unit}", (value + 0.5).floor())
        }
    }
    if count < 1_000 {
        return count.to_string();
    }
    let count = count as f64;
    if count < 999_500.0 {
        short(count / 1_000.0, "k")
    } else {
        short(count / 1_000_000.0, "M")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_tokens() {
        assert_eq!(format_tokens(999), "999");
        assert_eq!(format_tokens(1_000), "1k");
        assert_eq!(format_tokens(12_400), "12.4k");
        assert_eq!(format_tokens(250_000), "250k");
        assert_eq!(format_tokens(999_499), "999k");
        assert_eq!(format_tokens(1_200_000), "1.2M");
    }

    #[test]
    fn rounds_halves_up() {
        assert_eq!(js_round(2.5), 3.0);
        assert_eq!(js_round(-2.5), -2.0);
        assert_eq!(js_round(2.4), 2.0);
    }

    #[test]
    fn pluralises() {
        assert_eq!(plural(1, "line"), "1 line");
        assert_eq!(plural(3, "line"), "3 lines");
    }

    #[test]
    fn fills_usage_cells() {
        assert_eq!(usage_cells(0.0, 8), 0);
        assert_eq!(usage_cells(0.2, 8), 1);
        assert_eq!(usage_cells(34.0, 8), 3);
        assert_eq!(usage_cells(100.0, 8), 8);
        assert_eq!(usage_cells(f64::NAN, 8), 0);
    }
}
