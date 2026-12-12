//! Slash completions also have built-ins before a host catalog arrives.

use super::*;
use crate::ui::command_menu;
use std::rc::Rc;

pub(super) fn menu_commands(store: &Store) -> Rc<Vec<MenuCommand>> {
    if !store.session.commands.is_empty() {
        return command_menu::menu_commands(store);
    }
    thread_local! {
        static FALLBACK: Rc<Vec<MenuCommand>> = Rc::new(FALLBACK_COMMANDS
            .iter()
            .enumerate()
            .map(|(index, (name, description))| MenuCommand {
                index,
                name: (*name).to_string(),
                label: (*name).to_string(),
                aliases: Vec::new(),
                detail: (*description).to_string(),
                skill: false,
            })
            .collect());
    }
    FALLBACK.with(Rc::clone)
}

fn bare_name(name: &str) -> &str {
    name.strip_prefix("skill:").unwrap_or(name)
}

/// Rows for `query` over `commands`: bare-name matches, then `skill:` full-name matches, then alias matches; the
/// command the query names in full leads (Enter runs the first row).
pub(super) fn command_rows(commands: &[MenuCommand], query: &str) -> Vec<usize> {
    let names: Vec<&str> = commands.iter().map(|row| bare_name(&row.name)).collect();
    let bare = fuzzy::fuzzy_filter(&names, query);
    let in_bare = |index: usize| bare.contains(&index);
    let full_candidates: Vec<usize> = (0..commands.len())
        .filter(|&index| commands[index].name.starts_with("skill:") && !in_bare(index))
        .collect();
    let full_names: Vec<&str> = full_candidates
        .iter()
        .map(|&index| commands[index].name.as_str())
        .collect();
    let full: Vec<usize> = fuzzy::fuzzy_filter(&full_names, query)
        .into_iter()
        .map(|at| full_candidates[at])
        .collect();
    let alias_candidates: Vec<usize> = (0..commands.len())
        .filter(|&index| {
            !commands[index].aliases.is_empty() && !in_bare(index) && !full.contains(&index)
        })
        .collect();
    let alias_texts: Vec<String> = alias_candidates
        .iter()
        .map(|&index| commands[index].aliases.join(" "))
        .collect();
    let aliased: Vec<usize> = fuzzy::fuzzy_filter(&alias_texts, query)
        .into_iter()
        .map(|at| alias_candidates[at])
        .collect();
    let mut ranked: Vec<usize> = bare.iter().copied().chain(full).chain(aliased).collect();
    if let Some(exact) = ranked.iter().position(|&index| {
        commands[index].name == query || commands[index].aliases.iter().any(|alias| alias == query)
    }) && exact > 0
    {
        let leader = ranked.remove(exact);
        ranked.insert(0, leader);
    }
    ranked
}
