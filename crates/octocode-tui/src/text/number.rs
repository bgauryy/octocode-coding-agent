//! Number formats shared by the footer, tool cards and pickers: tokens, money, cost and numeric cells.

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

/// `formatMoney`: `$0.00` at or below zero, 4 decimals under `$0.01`, 3 decimals
/// under `$0.10`, 2 decimals from `$0.10` up.
pub fn format_money(dollars: f64) -> String {
    if !dollars.is_finite() || dollars <= 0.0 {
        return "$0.00".to_string();
    }
    if dollars < 0.01 {
        let scaled = js_round(dollars * 10_000.0) / 10_000.0;
        format!("${scaled:.4}")
    } else if dollars < 0.1 {
        let scaled = js_round(dollars * 1_000.0) / 1_000.0;
        format!("${scaled:.3}")
    } else {
        let scaled = js_round(dollars * 100.0) / 100.0;
        format!("${scaled:.2}")
    }
}

/// Estimated cost text: `≈$0.42`, `cost n/a`, `≈$0.42 + n/a`, or `""` when zero.
pub fn format_cost(cost: f64, unpriced: bool) -> String {
    let has_cost = cost.is_finite() && cost > 0.0;
    let approx = crate::theme::glyphs::set().approx;
    match (has_cost, unpriced) {
        (true, true) => format!("{approx}{} + n/a", format_money(cost)),
        (true, false) => format!("{approx}{}", format_money(cost)),
        (false, true) => "cost n/a".to_string(),
        (false, false) => String::new(),
    }
}

fn is_compound_duration(s: &str) -> bool {
    let mut saw_pair = false;
    let mut digits = 0usize;
    for ch in s.chars() {
        if ch.is_ascii_digit() {
            digits += 1;
        } else if matches!(ch, 'd' | 'h' | 'm' | 's') && digits > 0 {
            saw_pair = true;
            digits = 0;
        } else {
            return false;
        }
    }
    saw_pair && digits == 0
}

/// Whether `text` is a numeric quantity (count, money, percentage, delta or duration) that aligns right in tables and
/// status rows.
pub fn is_numeric_cell(text: &str) -> bool {
    let s = text.trim();
    if s.is_empty() {
        return false;
    }
    if is_compound_duration(s) {
        return true;
    }
    let s = s.strip_prefix(['≈', '~', '+', '-', '−']).unwrap_or(s);
    let s = s.strip_prefix('$').unwrap_or(s);
    let s = s
        .strip_suffix("ms")
        .or_else(|| s.strip_suffix(['%', 'k', 'M', 'B', 's', 'm', 'h', 'd']))
        .unwrap_or(s);
    if s.is_empty() {
        return false;
    }
    let mut digits = 0usize;
    let mut dots = 0usize;
    for ch in s.chars() {
        if ch.is_ascii_digit() {
            digits += 1;
        } else if ch == '.' {
            dots += 1;
            if dots > 1 {
                return false;
            }
        } else if ch == ',' || ch == '_' {
            // Thousands separator.
        } else {
            return false;
        }
    }
    digits > 0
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

    #[test]
    fn formats_money_and_cost() {
        assert_eq!(format_money(0.0), "$0.00");
        assert_eq!(format_money(-1.0), "$0.00");
        assert_eq!(format_money(f64::NAN), "$0.00");
        assert_eq!(format_money(0.0042), "$0.0042");
        assert_eq!(format_money(0.042), "$0.042");
        assert_eq!(format_money(0.42), "$0.42");
        assert_eq!(format_cost(0.0, false), "");
        assert_eq!(format_cost(0.0, true), "cost n/a");
        assert_eq!(format_cost(0.42, false), "≈$0.42");
        assert_eq!(format_cost(0.42, true), "≈$0.42 + n/a");
    }

    #[test]
    fn detects_numeric_cells() {
        for sample in [
            "42", "1,204", "+88", "−12", "98.4%", "$0.42", "≈$1.24", "12.3k", "1.2M", "320ms",
            "1.2s", "3m04s",
        ] {
            assert!(is_numeric_cell(sample), "{sample}");
        }
        for non_numeric in ["", "alpha", "m1", "src/main.rs", "$", "done"] {
            assert!(!is_numeric_cell(non_numeric), "{non_numeric}");
        }
    }
}
