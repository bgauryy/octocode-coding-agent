//! The host's command catalog as the `/` menu lists it.

use super::*;
use std::cell::RefCell;
use std::rc::Rc;

// ---------------------------------------------------------------------------------------------------------------
// Command catalog (`menuCommands`, `commandSuggestions`)
// ---------------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub(super) struct MenuCommand {
    pub(super) name: String,
    pub(super) aliases: Vec<String>,
    /// `[tag] description · also /alias · hint`.
    pub(super) detail: String,
    pub(super) skill: bool,
}

pub(super) fn clean_line(text: &str) -> String {
    crate::ui::cells::notice::sanitize(text)
        .chars()
        .map(|ch| if matches!(ch, '\n' | '\t' | '\r') { ' ' } else { ch })
        .filter(|ch| {
            !matches!(
                ch,
                '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
            )
        })
        .collect()
}

fn is_skill(entry: &CommandEntry) -> bool {
    entry.source == CommandSource::Skill || entry.name.starts_with("skill:")
}

struct CachedMenu {
    catalog: Vec<CommandEntry>,
    menu: Rc<Vec<MenuCommand>>,
}

thread_local! {
    /// The menu last built and the catalog it was built from: a keystroke in the `/` list reuses it while the catalog is
    /// the same, so typing never rebuilds and re-sorts the rows. Compared by value, so any change of the catalog (a
    /// reload, a rebind) rebuilds it.
    static MENU: RefCell<Option<CachedMenu>> = const { RefCell::new(None) };
}

/// The catalog as the `/` menu lists it (`build_menu`), kept while the catalog stays the same.
pub(super) fn menu_commands(store: &Store) -> Rc<Vec<MenuCommand>> {
    let catalog = &store.session.commands;
    MENU.with_borrow_mut(|cached| {
        if let Some(entry) = cached.as_ref()
            && entry.catalog == *catalog
        {
            return Rc::clone(&entry.menu);
        }
        let menu = Rc::new(build_menu(catalog));
        *cached = Some(CachedMenu {
            catalog: catalog.clone(),
            menu: Rc::clone(&menu),
        });
        menu
    })
}

/// The catalog as the `/` menu lists it: names that are another command's alias are no rows, skills come last.
fn build_menu(catalog: &[CommandEntry]) -> Vec<MenuCommand> {
    if catalog.is_empty() {
        return FALLBACK_COMMANDS
            .iter()
            .map(|(name, description)| MenuCommand {
                name: (*name).to_string(),
                aliases: Vec::new(),
                detail: (*description).to_string(),
                skill: false,
            })
            .collect();
    }
    let alias_names: Vec<&str> = catalog
        .iter()
        .flat_map(|entry| entry.aliases.iter().map(String::as_str))
        .collect();
    let mut rows: Vec<MenuCommand> = catalog
        .iter()
        .filter(|entry| is_skill(entry) || !alias_names.contains(&entry.name.as_str()))
        .map(|entry| {
            let mut description = clean_line(&entry.description).trim().to_string();
            if let Some(tag) = entry.source_tag.as_deref().filter(|tag| !tag.is_empty()) {
                description = if description.is_empty() {
                    format!("[{tag}]")
                } else {
                    format!("[{tag}] {description}")
                };
            }
            if !entry.aliases.is_empty() && !is_skill(entry) {
                let also = format!(
                    "also {}",
                    entry
                        .aliases
                        .iter()
                        .map(|alias| format!("/{alias}"))
                        .collect::<Vec<_>>()
                        .join(" ")
                );
                description = if description.is_empty() {
                    also
                } else {
                    format!("{description} · {also}")
                };
            }
            let hint = entry
                .argument_hint
                .as_deref()
                .map(|hint| clean_line(hint).trim().to_string())
                .filter(|hint| !hint.is_empty());
            let detail = match hint {
                Some(hint) if description.is_empty() => hint,
                Some(hint) => format!("{description} · {hint}"),
                None => description,
            };
            MenuCommand {
                name: entry.name.clone(),
                aliases: entry.aliases.clone(),
                detail,
                skill: is_skill(entry),
            }
        })
        .collect();
    // A stable partition: skills after everything else.
    rows.sort_by_key(|row| row.skill);
    rows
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
