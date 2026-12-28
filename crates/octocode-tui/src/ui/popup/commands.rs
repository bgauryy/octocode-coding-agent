//! Slash completions also have built-ins before a host catalog arrives.

use super::*;
use crate::ui::command_menu;
use std::cell::RefCell;
use std::rc::Rc;

pub(super) fn find_command<'a>(
    commands: &'a [CommandEntry],
    name: &str,
) -> Option<&'a CommandEntry> {
    commands
        .iter()
        .find(|entry| entry.name == name || entry.aliases.iter().any(|alias| alias == name))
}

pub(super) fn requires_argument(entry: &CommandEntry) -> bool {
    entry
        .argument_hint
        .as_deref()
        .is_some_and(|hint| hint.trim_start().starts_with('<'))
}

struct CachedFallback {
    sep: &'static str,
    menu: Rc<Vec<MenuCommand>>,
}

pub(crate) fn fallback_menu_commands() -> Rc<Vec<MenuCommand>> {
    thread_local! {
        static FALLBACK: RefCell<Option<CachedFallback>> = const { RefCell::new(None) };
    }
    let sep = crate::theme::glyphs::set().sep;
    FALLBACK.with_borrow_mut(|cached| {
        if let Some(entry) = cached.as_ref()
            && entry.sep == sep
        {
            return Rc::clone(&entry.menu);
        }
        let built = Rc::new(
            FALLBACK_COMMANDS
                .iter()
                .enumerate()
                .map(|(index, &(name, description, aliases))| {
                    let alias_list: Vec<String> =
                        aliases.iter().map(|alias| (*alias).to_string()).collect();
                    let detail = if alias_list.is_empty() {
                        description.to_string()
                    } else {
                        let also = alias_list
                            .iter()
                            .map(|alias| format!("/{alias}"))
                            .collect::<Vec<_>>()
                            .join(" ");
                        format!("{description}{sep}also {also}")
                    };
                    MenuCommand {
                        index,
                        name: name.to_string(),
                        label: name.to_string(),
                        aliases: alias_list,
                        detail,
                        skill: false,
                    }
                })
                .collect(),
        );
        *cached = Some(CachedFallback {
            sep,
            menu: Rc::clone(&built),
        });
        built
    })
}

pub(super) fn menu_commands(store: &Store) -> Rc<Vec<MenuCommand>> {
    if !store.session.commands.is_empty() {
        return command_menu::menu_commands(store);
    }
    fallback_menu_commands()
}

fn bare_name(name: &str) -> &str {
    name.strip_prefix("skill:").unwrap_or(name)
}

/// Whether `word` (`/tmp`) names a folder at the root of the disk and starts the name of no row in `commands`: the user
/// means the folder, not a row that only resembles it.
pub(super) fn names_root_folder(commands: &[MenuCommand], word: &str) -> bool {
    let name = &word[1..];
    let starts_a_name = |row: &MenuCommand| {
        row.name.starts_with(name)
            || bare_name(&row.name).starts_with(name)
            || row.aliases.iter().any(|alias| alias.starts_with(name))
    };
    !name.is_empty() && !commands.iter().any(starts_a_name) && Path::new(word).is_dir()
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
    let mut aliased_scored: Vec<(usize, f64)> = (0..commands.len())
        .filter(|&index| {
            !commands[index].aliases.is_empty() && !in_bare(index) && !full.contains(&index)
        })
        .filter_map(|index| {
            let best = commands[index]
                .aliases
                .iter()
                .filter_map(|alias| {
                    let hit = fuzzy::fuzzy_match(query, alias);
                    hit.matches.then_some(hit.score)
                })
                .min_by(f64::total_cmp)?;
            Some((index, best))
        })
        .collect();
    aliased_scored.sort_by(|a, b| a.1.total_cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    let aliased: Vec<usize> = aliased_scored.into_iter().map(|(index, _)| index).collect();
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
