//! Dialogs and pickers: builds the layer for each overlay entry.
//!
//! `/resume` is the host's: it answers with a `pickSession` request, drawn as a `UiDialog`.

pub mod approval;
pub mod ask;
mod choice_rows;
pub mod commands;
pub mod dialogs;
pub mod fork;
pub mod hotkeys;
pub mod links;
pub mod list_kit;
pub mod model;
pub mod page;
pub mod panel;
pub mod picker;
pub mod session;
pub mod settings;
pub mod theme;
pub mod theme_select;
pub mod thinking;
pub mod tree;
pub mod trust;

use crate::store::{OverlayEntry, OverlayKind, Store};

use super::component::Layer;
use super::queue::QueueListLayer;
use picker::PickerLayer;

/// The layer for `entry`.
pub fn build(entry: &OverlayEntry, store: &Store) -> Option<Box<dyn Layer>> {
    let id = entry.id;
    Some(match &entry.kind {
        OverlayKind::UiDialog { request_id }
            if matches!(
                store.overlay.ui_request(request_id),
                Some(crate::protocol::UiRequest::PickSession(_))
            ) =>
        {
            Box::new(session::SessionLayer::new(id, request_id, store)?)
        }
        OverlayKind::UiDialog { request_id }
            if matches!(
                store.overlay.ui_request(request_id),
                Some(crate::protocol::UiRequest::Page(_))
            ) =>
        {
            Box::new(page::PageLayer::new(id, request_id, store)?)
        }
        OverlayKind::Links => Box::new(links::LinksLayer::new(id)),
        OverlayKind::Panel { panel_id } => Box::new(panel::PanelLayer::new(panel_id)),
        // One layer per `ui.request` id; `session.awaiting` never opens one.
        OverlayKind::UiDialog { request_id } => dialogs::build(id, request_id, store)?,
        OverlayKind::ModelPicker => {
            let mut layer = PickerLayer::new(id, model::ModelSource::default());
            layer.query = store.overlay.data.model_query.clone().unwrap_or_default();
            Box::new(layer)
        }
        OverlayKind::ThinkingPicker => Box::new(PickerLayer::new(id, thinking::ThinkingSource)),
        OverlayKind::ForkPicker => Box::new(PickerLayer::new(id, fork::ForkSource)),
        OverlayKind::TreePicker => Box::new(PickerLayer::new(id, tree::TreeSource::new(store))),
        OverlayKind::SettingsPicker => Box::new(PickerLayer::new(
            id,
            settings::SettingsSource::new(store.overlay.data.settings_project_scope),
        )),
        OverlayKind::ThemePicker => Box::new(PickerLayer::new(id, theme::ThemeSource::default())),
        OverlayKind::Hotkeys => Box::new(PickerLayer::new(id, hotkeys::HotkeysSource)),
        OverlayKind::Commands { query } => {
            let mut layer = PickerLayer::new(id, commands::CommandsSource);
            layer.query = query.clone().unwrap_or_default();
            Box::new(layer)
        }
        OverlayKind::QueueList => Box::new(QueueListLayer::new(id)),
    })
}
