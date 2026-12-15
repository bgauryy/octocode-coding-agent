//! The host catalog in display order for slash completion and the command picker.
//! Keep host indices intact, even when aliases are hidden and skills move to the end.

use std::cell::RefCell;
use std::collections::HashSet;
use std::rc::Rc;

use crate::protocol::{CommandEntry, CommandSource};
use crate::store::Store;
use crate::text::sanitize::sanitize_terminal_text;

#[derive(Debug, Clone, PartialEq)]
pub(super) struct MenuCommand {
    pub(super) index: usize,
    pub(super) name: String,
    pub(super) label: String,
    pub(super) aliases: Vec<String>,
    /// `[tag] description · also /alias · hint`.
    pub(super) detail: String,
    pub(super) skill: bool,
}

pub(super) fn clean_line(text: &str) -> String {
    sanitize_terminal_text(text).replace(['\n', '\t'], " ")
}

fn field(text: &str) -> String {
    clean_line(text).trim().to_string()
}

pub(super) fn is_skill(entry: &CommandEntry) -> bool {
    entry.source == CommandSource::Skill || entry.name.starts_with("skill:")
}

struct CachedMenu {
    catalog: Vec<CommandEntry>,
    /// The glyph set's separator the details were joined with: another set rebuilds the rows.
    sep: &'static str,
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
            && entry.sep == crate::theme::glyphs::set().sep
        {
            return Rc::clone(&entry.menu);
        }
        let menu = Rc::new(build_menu(catalog));
        *cached = Some(CachedMenu {
            catalog: catalog.clone(),
            sep: crate::theme::glyphs::set().sep,
            menu: Rc::clone(&menu),
        });
        menu
    })
}

/// The catalog as the `/` menu lists it: names that are another command's alias are no rows, skills come last.
fn build_menu(catalog: &[CommandEntry]) -> Vec<MenuCommand> {
    let alias_names: HashSet<&str> = catalog
        .iter()
        .flat_map(|entry| entry.aliases.iter().map(String::as_str))
        .collect();
    let mut rows: Vec<MenuCommand> = catalog
        .iter()
        .enumerate()
        .filter_map(|(index, entry)| {
            let skill = is_skill(entry);
            if !skill && alias_names.contains(entry.name.as_str()) {
                return None;
            }
            let mut parts = Vec::with_capacity(3);
            let description = field(&entry.description);
            if let Some(tag) = entry
                .source_tag
                .as_deref()
                .map(field)
                .filter(|tag| !tag.is_empty())
            {
                parts.push(if description.is_empty() {
                    format!("[{tag}]")
                } else {
                    format!("[{tag}] {description}")
                });
            } else if !description.is_empty() {
                parts.push(description);
            }
            if !skill && !entry.aliases.is_empty() {
                let mut also = String::from("also");
                for alias in entry
                    .aliases
                    .iter()
                    .map(|alias| field(alias))
                    .filter(|alias| !alias.is_empty())
                {
                    also.push_str(" /");
                    also.push_str(&alias);
                }
                if also != "also" {
                    parts.push(also);
                }
            }
            if let Some(hint) = entry
                .argument_hint
                .as_deref()
                .map(field)
                .filter(|hint| !hint.is_empty())
            {
                parts.push(hint);
            }
            Some(MenuCommand {
                index,
                name: entry.name.clone(),
                label: clean_line(&entry.name),
                aliases: entry.aliases.clone(),
                detail: parts.join(crate::theme::glyphs::set().sep),
                skill,
            })
        })
        .collect();
    rows.sort_by_key(|row| row.skill);
    rows
}
