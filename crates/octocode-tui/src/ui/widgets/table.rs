//! Table column widths: the one owner of both column solvers. `water_fill` shares spare width in proportion to
//! need (Markdown grids); `level_fill` caps every column at one level (modal and tool grids).

/// Shares the spare columns: each column starts at its longest word; a column whose remaining need fits an equal share
/// of the spare takes it whole (repeatedly); the long columns split the rest in proportion to what each still needs.
pub fn water_fill(min_widths: &[usize], natural: &[usize], available: usize) -> Vec<usize> {
    let mut widths = min_widths.to_vec();
    let need = |widths: &[usize], i: usize| natural[i].saturating_sub(widths[i]);
    let mut spare = available as f64 - widths.iter().sum::<usize>() as f64;
    let mut hungry: Vec<usize> = (0..widths.len())
        .filter(|i| need(&widths, *i) > 0)
        .collect();
    loop {
        if hungry.is_empty() {
            break;
        }
        let share = spare / hungry.len() as f64;
        let small: Vec<usize> = hungry
            .iter()
            .copied()
            .filter(|i| need(&widths, *i) as f64 <= share)
            .collect();
        if small.is_empty() {
            break;
        }
        for i in small {
            spare -= need(&widths, i) as f64;
            widths[i] = natural[i];
        }
        hungry.retain(|i| need(&widths, *i) > 0);
    }
    let total_need: f64 = hungry.iter().map(|i| need(&widths, *i) as f64).sum();
    if total_need > 0.0 {
        let grown: Vec<f64> = hungry
            .iter()
            .map(|i| {
                ((need(&widths, *i) as f64 / total_need) * spare)
                    .floor()
                    .max(0.0)
            })
            .collect();
        for (k, i) in hungry.iter().enumerate() {
            widths[*i] += grown[k] as usize;
        }
        let mut leftover = spare - grown.iter().sum::<f64>();
        let mut order = hungry.clone();
        order.sort_by_key(|i| natural[*i].saturating_sub(widths[*i]));
        for i in order {
            if leftover <= 0.0 {
                break;
            }
            widths[i] += 1;
            leftover -= 1.0;
        }
    }
    widths
}

/// Column widths for `available` cells: natural widths when they fit, else a water-fill. Every column keeps at
/// least its longest word (capped) while that fits, and the surplus goes to the columns whose content is widest
/// first, so narrow columns stay whole.
pub fn level_fill(natural: &[usize], words: &[usize], available: usize) -> Vec<usize> {
    if natural.iter().sum::<usize>() <= available {
        return natural.to_vec();
    }
    let floors: Vec<usize> = natural
        .iter()
        .zip(words)
        .map(|(natural, word)| (*natural).min((*word).clamp(1, 12)))
        .collect();
    if floors.iter().sum::<usize>() >= available {
        // Not even the floors fit: shrink the widest columns until the sum is `available` (each at least 1).
        let mut widths = floors;
        while widths.iter().sum::<usize>() > available {
            let Some((index, _)) = widths
                .iter()
                .enumerate()
                .filter(|(_, width)| **width > 1)
                .max_by_key(|(_, width)| **width)
            else {
                break;
            };
            widths[index] -= 1;
        }
        return widths;
    }
    // The highest level `L` where sum(min(natural, max(L, floor))) fits (the sum grows with `L`: binary search,
    // so a cell holding a long log line costs no more than a short one).
    let total = |level: usize| -> usize {
        natural
            .iter()
            .zip(&floors)
            .map(|(natural, floor)| (*natural).min(level.max(*floor)))
            .sum()
    };
    let (mut best, mut high) = (1usize, natural.iter().copied().max().unwrap_or(1));
    while best < high {
        let middle = best + (high - best).div_ceil(2);
        if total(middle) <= available {
            best = middle;
        } else {
            high = middle - 1;
        }
    }
    let mut widths: Vec<usize> = natural
        .iter()
        .zip(&floors)
        .map(|(natural, floor)| (*natural).min(best.max(*floor)))
        .collect();
    // Hand the rounding remainder to the widest still-truncated columns.
    let mut spare = available.saturating_sub(widths.iter().sum());
    while spare > 0 {
        let Some(index) = (0..widths.len())
            .filter(|index| widths[*index] < natural[*index])
            .max_by_key(|index| natural[*index] - widths[*index])
        else {
            break;
        };
        widths[index] += 1;
        spare -= 1;
    }
    widths
}
