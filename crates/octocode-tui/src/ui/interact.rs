//! The interaction registry: every clickable, hoverable, draggable or scrollable rectangle drawn this frame.
//!
//! `ui::draw` clears it, then every component registers its regions while it renders (`view.interact.add(...)`).
//! Lookups are topmost first (highest `z`, then the latest added); a modal registers a full-screen blocker so nothing
//! beneath it reacts. After the draw, the hovered region's `HoverStyle` is applied to the buffer by `apply_hover`, so
//! hover never re-renders a component. Links are regions with `Target::Link`; the OSC 8 pass reads them from here.
//!
//! Every other package registers its regions here and nowhere else.
//!
//! Hover audit: Node paints hover only on the scrollbar thumb and the search navigation buttons (`tui-renderer.ts:43`),
//! never on cards, rows, thinking blocks or links. Packages may still ask for a hover style; `HoverPolicy` decides
//! whether it paints (`Parity`, the default: only the targets Node paints, see `is_parity_hover`; `All` with the
//! host's `extras`; `Off` under a screen reader).
//! Hover tracking (?1003) is requested by the terminal layer only while something reacts, so no component may depend
//! on hover to be usable.

use crate::ui::design::Stress as _;
use std::ops::{BitOr, BitOrAssign};
use std::sync::Arc;

use ratatui::buffer::Buffer;
use ratatui::layout::{Position, Rect};
use ratatui::style::Style;

use crate::store::CellId;
use crate::theme::{Theme, Token};

/// What a region is, as the input router sees it. Add variants here (additive) rather than encoding ids in strings.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Target {
    /// A modal's full-screen blocker: absorbs every pointer event beneath the modal.
    Blocker { layer: u64 },
    /// The transcript viewport (scroll, drag selection).
    Transcript,
    /// A cell's expand/collapse toggle (tool card header, long-response fold, summary).
    ToggleCell(CellId),
    /// A thinking run's header: the message and the run's index among its shown runs.
    ThinkingToggle(CellId, usize),
    /// The "jump to bottom" pill.
    JumpToBottom,
    /// A code fence's `[copy]` button: a click copies the raw code.
    CopyCode(Arc<str>),
    /// The header of a batch of read-only tool calls: a click folds or unfolds the batch.
    BatchToggle(CellId),
    /// A hyperlink (OSC 8 is emitted over its cells; a click asks the host to open it).
    Link { url: String },
    /// A workspace path (`path:line`); a click asks the host to open it.
    Path { path: String, line: Option<u32> },
    /// The prompt editor.
    Editor,
    /// A row of the autocomplete popup.
    PopupItem(usize),
    /// The autocomplete popup's frame (scroll).
    Popup,
    /// A list row inside a layer.
    ListRow { layer: u64, index: usize },
    /// A tab inside a layer (ask dialog tabs).
    Tab { layer: u64, index: usize },
    /// A scrollable body inside a layer.
    LayerBody { layer: u64 },
    /// A queued message in the queue area.
    QueueItem(usize),
    /// A scrollbar (drag to scroll).
    Scrollbar { owner: ScrollOwner },
    /// A row of a feature widget (the agents panel): `line` is the index in the lines the host sent.
    WidgetLine { key: String, line: usize },
    /// A row of the context menu (see `pointer::paint_menu`).
    MenuItem(usize),
    /// Escape hatch for a package's own targets until it adds a variant.
    Custom { owner: &'static str, id: u64 },
}

/// Who owns a scrollbar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ScrollOwner {
    Transcript,
}

/// What paints on hover.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum HoverPolicy {
    /// Every hover style a component registered: rows, cards, links (`host.settings.hover`, on by default except
    /// inside a multiplexer and under a screen reader; the host decides).
    All,
    /// Only what the host's terminal view paints: scrollbars, the transcript's search buttons and the context menu (the host's
    /// `hover` off, as inside tmux, screen or zellij, where bare motion is never tracked).
    #[default]
    Parity,
    /// Nothing paints on hover (screen reader).
    Off,
}

impl HoverPolicy {
    /// The policy for the host's settings: none under a screen reader, every hover style with `hover`, else parity.
    pub const fn for_settings(screen_reader: bool, hover: bool) -> Self {
        if screen_reader {
            Self::Off
        } else if hover {
            Self::All
        } else {
            Self::Parity
        }
    }

    /// Whether hovering `target` paints its hover style.
    pub fn paints(self, target: &Target) -> bool {
        match self {
            Self::All => true,
            Self::Parity => is_parity_hover(target),
            Self::Off => false,
        }
    }
}

/// The `Target::Custom` owner of the transcript's search navigation buttons (`ui/transcript.rs`).
const TRANSCRIPT_OWNER: &str = "transcript";

/// Whether the `Parity` policy paints a hover style on `target`.
pub fn is_parity_hover(target: &Target) -> bool {
    match target {
        Target::Scrollbar { .. } | Target::MenuItem(_) => true,
        Target::Custom { owner, .. } => *owner == TRANSCRIPT_OWNER,
        _ => false,
    }
}

/// What a region reacts to.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Accepts(u8);

impl Accepts {
    pub const CLICK: Self = Self(1);
    pub const DOUBLE: Self = Self(1 << 1);
    pub const RIGHT: Self = Self(1 << 2);
    pub const DRAG: Self = Self(1 << 3);
    pub const SCROLL: Self = Self(1 << 4);
    pub const HOVER: Self = Self(1 << 5);
    pub const ALL: Self = Self(0b11_1111);

    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    #[cfg(test)]
    pub const fn contains(self, other: Self) -> bool {
        self.0 & other.0 == other.0
    }

    pub const fn intersects(self, other: Self) -> bool {
        self.0 & other.0 != 0
    }
}

impl BitOr for Accepts {
    type Output = Self;
    fn bitor(self, other: Self) -> Self {
        self.union(other)
    }
}

impl BitOrAssign for Accepts {
    fn bitor_assign(&mut self, other: Self) {
        *self = self.union(other);
    }
}

/// How a hovered region is painted (applied after the draw).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum HoverStyle {
    #[default]
    None,
    /// Background from a theme token (`selectedBg`).
    Bg(Token),
    Underline,
}

/// The pointer shape a region suggests (OSC 22 where supported; informational otherwise).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CursorHint {
    #[default]
    Default,
    Pointer,
    Text,
}

/// One registered rectangle.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Region {
    pub rect: Rect,
    pub target: Target,
    pub z: u16,
    pub hover: HoverStyle,
    pub cursor: CursorHint,
    pub tooltip: Option<String>,
    pub accepts: Accepts,
}

impl Region {
    /// A clickable, hoverable region with no hover paint.
    pub fn new(rect: Rect, target: Target) -> Self {
        Self {
            rect,
            target,
            z: 0,
            hover: HoverStyle::None,
            cursor: CursorHint::Pointer,
            tooltip: None,
            accepts: Accepts::CLICK | Accepts::HOVER,
        }
    }

    /// A scroll-only region (a viewport).
    pub fn scrollable(rect: Rect, target: Target) -> Self {
        Self {
            accepts: Accepts::SCROLL | Accepts::DRAG,
            cursor: CursorHint::Text,
            ..Self::new(rect, target)
        }
    }

    pub fn hover(mut self, hover: HoverStyle) -> Self {
        self.hover = hover;
        self
    }

    pub fn accepts(mut self, accepts: Accepts) -> Self {
        self.accepts = accepts;
        self
    }

    pub fn tooltip(mut self, tooltip: impl Into<String>) -> Self {
        self.tooltip = Some(tooltip.into());
        self
    }

    pub fn cursor(mut self, cursor: CursorHint) -> Self {
        self.cursor = cursor;
        self
    }

    fn is_blocker(&self) -> bool {
        matches!(self.target, Target::Blocker { .. })
    }
}

/// The regions of the current frame.
#[derive(Debug, Clone, Default)]
pub struct InteractionRegistry {
    regions: Vec<Region>,
    z: u16,
}

impl InteractionRegistry {
    /// Starts a new frame.
    pub fn clear(&mut self) {
        self.regions.clear();
        self.z = 0;
    }

    /// The z every following `add` gets (the draw sets one per layer).
    pub fn set_z(&mut self, z: u16) {
        self.z = z;
    }

    /// Registers a region at the current z. Empty rectangles are ignored.
    pub fn add(&mut self, mut region: Region) {
        if region.rect.width == 0 || region.rect.height == 0 {
            return;
        }
        region.z = self.z;
        self.regions.push(region);
    }

    /// Registers a modal's blocker over `area`.
    pub fn blocker(&mut self, area: Rect, layer: u64) {
        self.add(Region {
            hover: HoverStyle::None,
            cursor: CursorHint::Default,
            accepts: Accepts::ALL,
            ..Region::new(area, Target::Blocker { layer })
        });
    }

    /// Regions containing `position`, topmost first.
    fn stack_at(&self, position: Position) -> impl Iterator<Item = &Region> {
        let mut hits: Vec<(usize, &Region)> = self
            .regions
            .iter()
            .enumerate()
            .filter(|(_, region)| region.rect.contains(position))
            .collect();
        hits.sort_by(|(a_index, a), (b_index, b)| b.z.cmp(&a.z).then(b_index.cmp(a_index)));
        hits.into_iter().map(|(_, region)| region)
    }

    /// The topmost region under `position`, whatever it accepts.
    #[cfg(test)]
    pub fn at(&self, position: Position) -> Option<&Region> {
        self.stack_at(position).next()
    }

    /// The topmost region under `position` that accepts any of `accepts`; a blocker stops the search (and is
    /// returned, so the event is absorbed).
    pub fn find(&self, position: Position, accepts: Accepts) -> Option<&Region> {
        self.stack_at(position)
            .find(|region| region.is_blocker() || region.accepts.intersects(accepts))
    }

    /// The region registered for `target` this frame.
    pub fn by_target(&self, target: &Target) -> Option<&Region> {
        self.regions
            .iter()
            .rev()
            .find(|region| &region.target == target)
    }

    /// Every region registered for `target` this frame (a card's toggle rows, both halves of a wrapped link).
    pub fn regions_for<'a>(&'a self, target: &'a Target) -> impl Iterator<Item = &'a Region> + 'a {
        self.regions
            .iter()
            .filter(move |region| &region.target == target)
    }

    pub fn regions(&self) -> &[Region] {
        &self.regions
    }

    /// Link regions (for the OSC 8 pass), bottom first.
    pub fn links(&self) -> impl Iterator<Item = (Rect, &str)> {
        self.regions
            .iter()
            .filter_map(|region| match &region.target {
                Target::Link { url } => Some((region.rect, url.as_str())),
                _ => None,
            })
    }
}

/// Paints `region`'s hover style over its cells.
pub fn apply_hover(buf: &mut Buffer, region: &Region, theme: &Theme) {
    let patch = match region.hover {
        HoverStyle::None => return,
        HoverStyle::Bg(Token::SelectedBg) => crate::ui::design::selected_row_style(theme),
        HoverStyle::Bg(token) => theme.style(token),
        HoverStyle::Underline => Style::default().emphasize(crate::ui::design::Emphasis::Underline),
    };
    let area = region.rect.intersection(buf.area);
    buf.set_style(area, patch);
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::style::Modifier;

    fn rect(x: u16, y: u16, width: u16, height: u16) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    #[test]
    fn finds_the_topmost_region() {
        let mut registry = InteractionRegistry::default();
        registry.add(Region::scrollable(rect(0, 0, 80, 20), Target::Transcript));
        registry.add(Region::new(rect(2, 5, 30, 1), Target::JumpToBottom));
        let at = Position { x: 3, y: 5 };
        assert_eq!(
            registry.at(at).map(|region| &region.target),
            Some(&Target::JumpToBottom)
        );
        // Scroll goes past a click-only region to the viewport beneath it.
        assert_eq!(
            registry
                .find(at, Accepts::SCROLL)
                .map(|region| &region.target),
            Some(&Target::Transcript)
        );
    }

    #[test]
    fn a_modal_blocker_absorbs_everything_beneath() {
        let mut registry = InteractionRegistry::default();
        registry.add(Region::scrollable(rect(0, 0, 80, 20), Target::Transcript));
        registry.add(Region::new(rect(0, 10, 80, 1), Target::JumpToBottom));
        registry.set_z(100);
        registry.blocker(rect(0, 0, 80, 24), 7);
        registry.add(Region::new(
            rect(10, 5, 20, 1),
            Target::ListRow { layer: 7, index: 0 },
        ));
        let beneath = Position { x: 1, y: 10 };
        assert_eq!(
            registry.find(beneath, Accepts::CLICK).map(|r| &r.target),
            Some(&Target::Blocker { layer: 7 })
        );
        assert_eq!(
            registry.find(beneath, Accepts::SCROLL).map(|r| &r.target),
            Some(&Target::Blocker { layer: 7 })
        );
        let row = Position { x: 12, y: 5 };
        assert_eq!(
            registry.find(row, Accepts::CLICK).map(|r| &r.target),
            Some(&Target::ListRow { layer: 7, index: 0 })
        );
    }

    #[test]
    fn hover_paints_after_the_draw() {
        let theme = Theme::default();
        let mut buf = Buffer::empty(rect(0, 0, 10, 2));
        let region =
            Region::new(rect(0, 0, 4, 1), Target::JumpToBottom).hover(HoverStyle::Underline);
        apply_hover(&mut buf, &region, &theme);
        assert!(buf[(0, 0)].modifier.contains(Modifier::UNDERLINED));
        assert!(!buf[(5, 0)].modifier.contains(Modifier::UNDERLINED));
    }

    #[test]
    fn parity_policy_paints_only_what_node_paints() {
        assert!(is_parity_hover(&Target::Scrollbar {
            owner: ScrollOwner::Transcript
        }));
        assert!(is_parity_hover(&Target::Custom {
            owner: "transcript",
            id: 1
        }));
        assert!(is_parity_hover(&Target::MenuItem(0)));
        for target in [
            Target::ToggleCell(CellId::Tool("t".to_string())),
            Target::Link {
                url: "https://example.com".to_string(),
            },
            Target::PopupItem(0),
            Target::ListRow { layer: 1, index: 0 },
            Target::JumpToBottom,
        ] {
            assert!(!is_parity_hover(&target), "{target:?}");
        }
    }

    #[test]
    fn the_hosts_hover_setting_picks_the_policy() {
        let card = Target::ToggleCell(CellId::Tool("t".to_string()));
        let bar = Target::Scrollbar {
            owner: ScrollOwner::Transcript,
        };
        assert_eq!(HoverPolicy::for_settings(false, true), HoverPolicy::All);
        // The host turns `hover` off inside a multiplexer: what Node paints.
        assert_eq!(HoverPolicy::for_settings(false, false), HoverPolicy::Parity);
        // A screen reader turns hover off whatever the setting.
        assert_eq!(HoverPolicy::for_settings(true, true), HoverPolicy::Off);
        assert_eq!(HoverPolicy::for_settings(true, false), HoverPolicy::Off);
        assert!(!HoverPolicy::Parity.paints(&card));
        assert!(HoverPolicy::Parity.paints(&bar));
        assert!(HoverPolicy::All.paints(&card));
        assert!(!HoverPolicy::Off.paints(&bar));
    }

    #[test]
    fn every_region_of_a_target_is_listed() {
        let mut registry = InteractionRegistry::default();
        let link = Target::Link {
            url: "https://example.com".to_string(),
        };
        // A wrapped link: two rows, one target.
        registry.add(Region::new(rect(70, 3, 10, 1), link.clone()));
        registry.add(Region::new(rect(0, 4, 8, 1), Target::JumpToBottom));
        registry.add(Region::new(rect(0, 4, 6, 1), link.clone()));
        let rows: Vec<u16> = registry.regions_for(&link).map(|r| r.rect.y).collect();
        assert_eq!(rows, vec![3, 4]);
    }
}
