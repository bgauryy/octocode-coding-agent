//! `RichBlock::Image` and the image state: protocol picker, probe, asset requests and the encoded-thumbnail cache.
//!
//! Decisions:
//! - Image protocol and cell pixel size are queried in the single bounded `probe::ask` startup batch (ended by DA1,
//!   100 ms max, zero background threads), then turned into a `Picker` in `probe` with `TIOCGWINSZ` and `TERM_PROGRAM`
//!   fallbacks (`Picker::from_query_stdio` is never called because it blocks 2,000 ms and leaks a stdin reader thread
//!   when a terminal answers DA1 without DSR `CSI 5 n`). With images off, or inside tmux or screen, no `Picker` is made
//!   at startup at all: making one runs `tmux set -p allow-passthrough on` under tmux, which changes the user's pane.
//!   A picker is then made only when a thumbnail is actually built. The probe records the protocol and font size so
//!   layouts stay pure.
//! - Inline images are drawn only when the host says so (`host.meta.terminal.images`) and the protocol is kitty or
//!   iTerm2 (TS parity), or sixel when the host names it. Halfblocks never draw inline; the TS fallback line
//!   ` [Image attachment: name, N bytes]` (dim, sanitized, one column of padding, wrapped) is shown instead, and
//!   while the bytes are on their way.
//! - A visible image block asks for its bytes (`ImageState::take_wanted` -> `Outgoing::AssetRead`); the response
//!   lands in `store.transcript.assets`. The block's height comes from the pixel size read from the encoded header
//!   (or the wire), so the layout is pure in the store and grows once the bytes arrive.
//! - Size as `Image.render`: at most 60 columns and two less than the row,
//!   at most as many rows as make that width square in pixels, scaled up or down to fill that box
//!   (`calculateImageCellSize`, with kitty's less-distorted cell count).
//! - Decode with a 32 MiB `image::Limits` and build `SlicedProtocol::new_with_resize` on a worker thread (a panic
//!   or a build past `BUILD_TIMEOUT` counts as a failure, so polling stops); cache by `(asset id, revision, cols,
//!   protocol)`, 16 entries / 32 MiB, least recently used out.
//! - Draw with `SlicedImage::new(&protocol, (0, -first_row))` so partial clipping is exact.
//! - Kitty images are deleted on session switch and exit (`delete_sequence`); sixel and iTerm2 repaint once after an
//!   overlay closes (`take_repaint`).
//! - The image registers no interaction region: nothing opens an image yet (the preview modal needs a host setting
//!   first), and a dead region would swallow the transcript's drag selection.
//! - `ImageState` also holds `BlockCache`, the offscreen renders of the other rich blocks (`ui/rich.rs`).

use std::collections::{HashMap, HashSet};
use std::io::Cursor;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicU8, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::layout::{Rect, Size};
use ratatui::widgets::Widget;
use ratatui_image::picker::{Capability, Picker, ProtocolType};
use ratatui_image::protocol::Protocol;
use ratatui_image::protocol::iterm2::Iterm2;
use ratatui_image::protocol::kitty::Kitty;
use ratatui_image::protocol::sixel::Sixel;
use ratatui_image::sliced::{SlicedImage, SlicedProtocol};
use ratatui_image::{FilterType, FontSize, Resize};
use serde::Deserialize;

use crate::protocol::{Asset, AssetPayload, HostTerminal};
use crate::text::escape as osc;
use crate::text::sanitize::sanitize_terminal_text;
use crate::text::wrap::wrap_text;
use crate::theme::Token;
use crate::ui::ViewState;
use crate::ui::component::Ctx;

/// The most columns `imageWidthCells` may ask for: the setting counts cells, and no terminal is wider than this.
pub const THUMB_COLS_CEILING: u16 = 500;
/// Decode allocation cap.
pub const DECODE_MAX_BYTES: u64 = 32 * 1024 * 1024;
/// Cache bounds.
pub const CACHE_ENTRIES: usize = 16;
pub const CACHE_BYTES: usize = 32 * 1024 * 1024;
/// A resize waits this long for the width to settle before encoding again.
const REBUILD_DEBOUNCE: Duration = Duration::from_millis(120);
/// Polling while a thumbnail is being built.
const BUILD_POLL: Duration = Duration::from_millis(50);
/// A build still running after this long has failed (a stuck decoder must not poll forever).
const BUILD_TIMEOUT: Duration = Duration::from_secs(10);
/// Bound concurrent payload copies and image decodes, including old sessions and timed-out builds.
const MAX_WORKERS: usize = 2;
/// Cap for per-session image tracking side-maps (`first_wanted`, `failed`, `requested`).
const MAX_TRACKED_IMAGES: usize = 512;
/// Encoded bytes read for the header probe (PNG, GIF and WebP headers are far smaller; JPEG may need the rest).
const HEADER_PREFIX: usize = 64 * 1024;

static PROBED: AtomicU8 = AtomicU8::new(0);
static FONT: AtomicU32 = AtomicU32::new((10 << 16) | 20);
static NEXT_KITTY_ID: AtomicU32 = AtomicU32::new(1);

fn next_kitty_id() -> u32 {
    loop {
        let id = NEXT_KITTY_ID.fetch_add(1, Ordering::Relaxed);
        if id != 0 {
            return id;
        }
    }
}

fn kitty_delete_id(id: u32, tmux_passthrough: bool) -> String {
    let raw = format!("\x1b_Ga=d,d=I,i={id}\x1b\\");
    if tmux_passthrough {
        osc::tmux_wrap(&raw)
    } else {
        raw
    }
}

/// Draws a bordered dim `[image hidden behind dialog]` placeholder when a Sixel or iTerm2 image is occluded by an
/// overlay rect.
fn draw_occluded_placeholder(ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let dim = ctx.theme.style(Token::Dim);
    let label = "[image hidden behind dialog]";
    if area.width >= 4 && area.height >= 3 {
        let block = crate::ui::design::frame_block(ctx.theme, None, Token::Dim);
        let inner = block.inner(area);
        block.render(area, buf);
        if inner.width > 0 && inner.height > 0 {
            let y = inner.y + inner.height / 2;
            let text = crate::text::truncate(label, usize::from(inner.width));
            buf.set_stringn(inner.x, y, text.as_ref(), usize::from(inner.width), dim);
        }
    } else {
        let text = crate::text::truncate(label, usize::from(area.width));
        buf.set_stringn(area.x, area.y, text.as_ref(), usize::from(area.width), dim);
    }
}

fn protocol_code(protocol: ProtocolType) -> u8 {
    match protocol {
        ProtocolType::Halfblocks => 0,
        ProtocolType::Kitty => 1,
        ProtocolType::Iterm2 => 2,
        ProtocolType::Sixel => 3,
    }
}

fn protocol_from_code(code: u8) -> Option<ProtocolType> {
    match code {
        1 => Some(ProtocolType::Kitty),
        2 => Some(ProtocolType::Iterm2),
        3 => Some(ProtocolType::Sixel),
        _ => None,
    }
}

/// The terminal's cell size in pixels (probed; 10x20, the halfblocks default, until then).
pub fn font_size() -> FontSize {
    let packed = FONT.load(Ordering::Relaxed);
    FontSize::new((packed >> 16) as u16, (packed & 0xffff) as u16)
}

/// The protocol the host asks for, parsed from `host.meta.terminal.imageProtocol`.
fn host_protocol(terminal: &HostTerminal) -> Option<ProtocolType> {
    match terminal.image_protocol.as_deref() {
        Some("kitty") => Some(ProtocolType::Kitty),
        Some("iterm2") => Some(ProtocolType::Iterm2),
        Some("sixel") => Some(ProtocolType::Sixel),
        _ => None,
    }
}

/// The protocol images draw with inline, or `None` (the fallback line). Needs `terminal.images`; the host's named
/// protocol wins over the probe; sixel only when the host names it (TS draws kitty and iTerm2 only).
pub fn inline_protocol(terminal: &HostTerminal) -> Option<ProtocolType> {
    if !terminal.images {
        return None;
    }
    let named = host_protocol(terminal);
    let protocol = named.or_else(|| protocol_from_code(PROBED.load(Ordering::Relaxed)))?;
    match protocol {
        ProtocolType::Kitty | ProtocolType::Iterm2 => Some(protocol),
        ProtocolType::Sixel => (named == Some(ProtocolType::Sixel)).then_some(protocol),
        ProtocolType::Halfblocks => None,
    }
}

/// An image to show (an `image` content block, an image tool result, a future ToolDisplay image block).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageBlock {
    #[serde(default)]
    pub text: String,
    pub asset: Asset,
    pub pixel_width: Option<u32>,
    pub pixel_height: Option<u32>,
}

impl ImageBlock {
    /// The fallback line of an image that cannot draw (`ContentAttachmentComponent`), without terminal controls.
    pub fn label(&self) -> String {
        let text = format!(
            "[Image attachment: {}, {} bytes]",
            self.asset.name.as_deref().unwrap_or(&self.asset.mime_type),
            self.asset.size
        );
        sanitize_terminal_text(&text).into_owned()
    }

    /// The fallback rows at `width`: `Text(label, 1, 0)` wraps inside one column of padding on each side.
    fn fallback_rows(&self, width: u16) -> Vec<String> {
        let inner = usize::from(width.saturating_sub(2)).max(1);
        let rows = wrap_text(&self.label(), inner);
        if rows.is_empty() {
            vec![String::new()]
        } else {
            rows
        }
    }

    fn fallback_height(&self, width: u16) -> u16 {
        u16::try_from(self.fallback_rows(width).len()).unwrap_or(u16::MAX)
    }

    /// The pixel size: from the wire, else from the fetched bytes' header.
    fn pixel_size(&self, ctx: &Ctx<'_>) -> Option<(u32, u32)> {
        if let (Some(width), Some(height)) = (self.pixel_width, self.pixel_height)
            && width > 0
            && height > 0
        {
            return Some((width, height));
        }
        let payload = ctx.store.transcript.assets.get(&self.asset.id)?;
        pixel_dimensions(&self.asset.id, &payload.data)
    }

    /// The thumbnail's cells at `width` once its pixel size is known.
    fn thumb_size(&self, ctx: &Ctx<'_>, width: u16, protocol: ProtocolType) -> Option<(u16, u16)> {
        let (w, h) = self.pixel_size(ctx)?;
        let font = font_size();
        let (max_cols, max_rows) = thumb_bounds(
            width,
            ctx.store.session.meta.settings.image_width_cells,
            font,
        );
        Some(thumb_cells(
            w,
            h,
            max_cols,
            max_rows,
            font,
            protocol == ProtocolType::Kitty,
        ))
    }

    /// Rows at `width`: the thumbnail's rows when it can draw and its size is known, else the fallback rows.
    pub fn height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        inline_protocol(&ctx.store.session.meta.terminal)
            .and_then(|protocol| self.thumb_size(ctx, width, protocol))
            .map_or_else(|| self.fallback_height(width), |(_, rows)| rows)
    }

    /// Draws rows `first_row..` of the fallback text into `area`.
    fn draw_fallback(&self, ctx: &Ctx<'_>, area: Rect, first_row: u16, buf: &mut Buffer) {
        let style = ctx.theme.style(Token::Dim);
        let rows = self.fallback_rows(area.width);
        let x = area.x.saturating_add(u16::from(area.width > 1));
        let max = usize::from(area.right().saturating_sub(x));
        for (y, text) in (area.top()..area.bottom()).zip(rows.iter().skip(usize::from(first_row))) {
            buf.set_stringn(x, y, text, max, style);
        }
    }

    /// Draws rows `first_row..` of the image into `area`.
    pub fn render(
        &self,
        ctx: &Ctx<'_>,
        area: Rect,
        first_row: u16,
        buf: &mut Buffer,
        view: &mut ViewState,
    ) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        let Some(protocol) = inline_protocol(&ctx.store.session.meta.terminal) else {
            self.draw_fallback(ctx, area, first_row, buf);
            return;
        };
        let is_raster_overlay_sensitive =
            matches!(protocol, ProtocolType::Iterm2 | ProtocolType::Sixel);
        let defer = is_raster_overlay_sensitive && view.images.defer_overlays;
        let occluded_now = is_raster_overlay_sensitive
            && (view.overlay_rects.iter().any(|rect| rect.intersects(area))
                || !view.layers.is_empty());
        if !defer {
            view.images.observe_overlay(occluded_now, protocol);
        }
        let images = &mut view.images;
        let Some(payload) = ctx.store.transcript.assets.get(&self.asset.id) else {
            let evicted = ctx
                .store
                .transcript
                .history
                .evicted
                .contains(&self.asset.id);
            images.want(&self.asset.id, evicted);
            self.draw_fallback(ctx, area, first_row, buf);
            return;
        };
        let Some((cols, rows)) = self.thumb_size(ctx, area.width, protocol) else {
            self.draw_fallback(ctx, area, first_row, buf);
            return;
        };
        let key = ImageKey {
            asset_id: self.asset.id.clone(),
            revision: self.asset.revision.clone(),
            cols,
            protocol: protocol_code(protocol),
        };
        images.poll();
        if let Some(thumb) = images.get(&key) {
            if defer {
                // Draw the placeholder first so overlays rendered later sit cleanly on top; `flush_deferred`
                // overwrites `area` with `SlicedImage` only when no overlay rect intersects `area`.
                draw_occluded_placeholder(ctx, area, buf);
                images.deferred.push(DeferredRaster {
                    area,
                    first_row,
                    thumb,
                    protocol,
                });
            } else if occluded_now {
                draw_occluded_placeholder(ctx, area, buf);
            } else {
                let offset = i16::try_from(first_row).unwrap_or(i16::MAX);
                SlicedImage::new(&thumb, (0, -offset).into()).render(area, buf);
                if protocol == ProtocolType::Kitty {
                    images.drew_kitty = true;
                }
            }
            return;
        }
        let pending = images.ensure(&key, payload, protocol, Size::new(cols, rows), ctx.now);
        if pending {
            view.request_frame_in(BUILD_POLL);
        }
        self.draw_fallback(ctx, area, first_row, buf);
    }
}

/// The box an image may fill at `width` (`Image.render`): `min(width - 2, imageWidthCells)` columns (at least one, at
/// most [`THUMB_COLS_CEILING`]) and as many rows as make those columns square in pixels.
pub fn thumb_bounds(width: u16, setting_cols: u16, font: FontSize) -> (u16, u16) {
    let preferred = setting_cols.clamp(1, THUMB_COLS_CEILING);
    let cols = width.saturating_sub(2).clamp(1, preferred);
    let (font_w, font_h) = (u32::from(font.width.max(1)), u32::from(font.height.max(1)));
    let rows = (u32::from(cols) * font_w).div_ceil(font_h).max(1);
    (cols, u16::try_from(rows).unwrap_or(u16::MAX))
}

/// `chooseLessDistortedCellCount`: one cell fewer when that is closer to the ideal count.
fn less_distorted(upper: f64, ideal: f64) -> f64 {
    if upper <= 1.0 {
        return upper;
    }
    let lower = upper - 1.0;
    let upper_distortion = (upper / ideal).max(ideal / upper);
    let lower_distortion = (lower / ideal).max(ideal / lower);
    if lower_distortion < upper_distortion {
        lower
    } else {
        upper
    }
}

/// Cells a `w` x `h` pixel image takes when scaled (up or down) into `max_cols` x `max_rows`
/// (`calculateImageCellSize`; `kitty` picks the less distorted count on the free axis).
pub fn thumb_cells(
    w: u32,
    h: u32,
    max_cols: u16,
    max_rows: u16,
    font: FontSize,
    kitty: bool,
) -> (u16, u16) {
    let (max_w, max_h) = (f64::from(max_cols.max(1)), f64::from(max_rows.max(1)));
    let (image_w, image_h) = (f64::from(w.max(1)), f64::from(h.max(1)));
    let (cell_w, cell_h) = (f64::from(font.width.max(1)), f64::from(font.height.max(1)));
    let width_scale = max_w * cell_w / image_w;
    let height_scale = max_h * cell_h / image_h;
    let scale = width_scale.min(height_scale);
    let mut cols = (image_w * scale / cell_w).ceil().clamp(1.0, max_w);
    let mut rows = (image_h * scale / cell_h).ceil().clamp(1.0, max_h);
    if kitty {
        if width_scale <= height_scale {
            let ideal = cols * cell_w * image_h / (image_w * cell_h);
            rows = less_distorted(rows, ideal);
        } else {
            let ideal = rows * cell_h * image_w / (image_h * cell_w);
            cols = less_distorted(cols, ideal);
        }
    }
    // Both are whole numbers in 1..=u16::MAX here.
    (cols as u16, rows as u16)
}

/// Standard or URL-safe base64, ignoring whitespace and stopping at padding. `None` on any other byte.
pub fn base64_decode(input: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(input.len() / 4 * 3 + 3);
    let (mut accumulator, mut bits) = (0u32, 0u32);
    for byte in input.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            b'\r' | b'\n' | b' ' | b'\t' => continue,
            _ => return None,
        };
        accumulator = (accumulator << 6) | u32::from(value);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((accumulator >> bits) as u8);
            accumulator &= (1 << bits) - 1;
        }
    }
    Some(out)
}

fn header_dimensions(data: &str) -> Option<(u32, u32)> {
    for take in [HEADER_PREFIX, usize::MAX] {
        let prefix = data.get(..take.min(data.len()))?;
        let bytes = base64_decode(prefix)?;
        let reader = image::ImageReader::new(Cursor::new(bytes))
            .with_guessed_format()
            .ok()?;
        if let Ok((width, height)) = reader.into_dimensions()
            && width > 0
            && height > 0
        {
            return Some((width, height));
        }
        if take >= data.len() {
            break;
        }
    }
    None
}

const DIMENSION_CACHE_CAP: usize = 256;

#[derive(Default)]
struct DimensionCacheInner {
    map: HashMap<(String, usize), Option<(u32, u32)>>,
    order: std::collections::VecDeque<(String, usize)>,
}

type DimensionCache = Mutex<DimensionCacheInner>;

/// The pixel size of a base64 image, read from its header once per asset.
pub fn pixel_dimensions(asset_id: &str, data: &str) -> Option<(u32, u32)> {
    static CACHE: OnceLock<DimensionCache> = OnceLock::new();
    let cache = CACHE.get_or_init(DimensionCache::default);
    let key = (asset_id.to_string(), data.len());
    if let Ok(guard) = cache.lock()
        && let Some(found) = guard.map.get(&key)
    {
        return *found;
    }
    let found = header_dimensions(data);
    if let Ok(mut guard) = cache.lock()
        && !guard.map.contains_key(&key)
    {
        while guard.map.len() >= DIMENSION_CACHE_CAP {
            if let Some(oldest) = guard.order.pop_front() {
                guard.map.remove(&oldest);
            } else {
                break;
            }
        }
        guard.order.push_back(key.clone());
        guard.map.insert(key, found);
    }
    found
}

/// Decodes `bytes` with an allocation cap.
pub fn decode_limited(bytes: &[u8], max_alloc: u64) -> Result<image::DynamicImage, String> {
    let mut reader = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|error| error.to_string())?;
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(max_alloc);
    reader.limits(limits);
    reader.decode().map_err(|error| error.to_string())
}

/// A finished thumbnail.
struct Built {
    protocol: SlicedProtocol,
    bytes: usize,
    kitty_id: Option<u32>,
}

fn encoded_bytes(protocol: &SlicedProtocol, fallback: usize) -> usize {
    match protocol {
        SlicedProtocol::Sliced(rows) => rows
            .iter()
            .map(|row| match row {
                Protocol::ITerm2(it) => it.data.len(),
                Protocol::Sixel(s) => s.data.len(),
                Protocol::Halfblocks(_) => fallback / rows.len().max(1),
                Protocol::Kitty(_) => fallback / rows.len().max(1),
            })
            .sum::<usize>()
            .max(1),
        SlicedProtocol::Halfblocks(_) | SlicedProtocol::Kitty(_) | SlicedProtocol::Sixel(_) => {
            fallback.max(1)
        }
    }
}

fn build(data: &str, picker: &Picker, size: Size, tmux: bool) -> Result<Built, String> {
    let bytes = base64_decode(data).ok_or_else(|| "invalid base64".to_string())?;
    let decoded = decode_limited(&bytes, DECODE_MAX_BYTES)?;
    let font = font_size();
    // Scale (up as well as down, as the TS image does) with a smooth filter: the default nearest filter aliases
    // screenshots badly.
    let resize = Resize::Scale(Some(FilterType::Triangle));
    if picker.protocol_type() == ProtocolType::Kitty {
        let actual_size = resize.size_for(&decoded, font, size);
        let resized = resize.resize(&decoded, font, actual_size, None);
        let raw_rgba = usize::try_from(resized.width())
            .unwrap_or(1)
            .saturating_mul(usize::try_from(resized.height()).unwrap_or(1))
            .saturating_mul(4);
        let b64_bytes = raw_rgba.div_ceil(3).saturating_mul(4);
        let kitty_id = next_kitty_id();
        let compress = picker
            .capabilities()
            .contains(&Capability::KittyCompression);
        let kitty = Kitty::new(resized, actual_size, kitty_id, tmux, compress)
            .map_err(|error| error.to_string())?;
        return Ok(Built {
            protocol: SlicedProtocol::Kitty(kitty),
            bytes: b64_bytes.max(1),
            kitty_id: Some(kitty_id),
        });
    }
    let pixels = usize::from(size.width)
        * usize::from(font.width)
        * usize::from(size.height)
        * usize::from(font.height);
    // Encode raster rows using the cell size measured by our single, bounded probe.
    // A second stdio probe here would compete with the input reader.
    let protocol = match picker.protocol_type() {
        protocol @ (ProtocolType::Iterm2 | ProtocolType::Sixel) => {
            let actual = resize.size_for(&decoded, font, size);
            let image = resize.resize(&decoded, font, actual, None);
            let height = u32::from(font.height);
            let row = Size::new(actual.width, 1);
            let mut rows = Vec::with_capacity(usize::from(actual.height));
            for y in (0..image.height()).step_by(height as usize) {
                let slice = image.crop_imm(0, y, image.width(), height.min(image.height() - y));
                let encoded = if protocol == ProtocolType::Sixel {
                    Sixel::new(slice, row, tmux).map(Protocol::Sixel)
                } else {
                    Iterm2::new(slice, row, tmux).map(Protocol::ITerm2)
                };
                rows.push(encoded.map_err(|error| error.to_string())?);
            }
            SlicedProtocol::Sliced(rows)
        }
        _ => SlicedProtocol::new_with_resize(picker, decoded, size, resize)
            .map_err(|error| error.to_string())?,
    };
    let measured = encoded_bytes(&protocol, pixels * 4);
    Ok(Built {
        protocol,
        bytes: measured,
        kitty_id: None,
    })
}

/// The name of a thumbnail worker's thread. Its panics are caught (`guard_panics`), so the terminal's panic hook leaves
/// the process running for them (`terminal::CONTAINED_PANIC_THREADS` names this thread).
pub const WORKER_THREAD: &str = "octocode-image";

/// Runs a worker's job: a panic is a failed build, not a thumbnail that never arrives.
fn guard_panics<T>(job: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
    std::panic::catch_unwind(AssertUnwindSafe(job))
        .unwrap_or_else(|_| Err("thumbnail build panicked".to_string()))
}

/// The cache key of an encoded thumbnail.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ImageKey {
    pub asset_id: String,
    pub revision: Option<String>,
    pub cols: u16,
    pub protocol: u8,
}

struct Entry {
    protocol: Arc<SlicedProtocol>,
    bytes: usize,
    used: u64,
    kitty_id: Option<u32>,
}

struct DeferredRaster {
    area: Rect,
    first_row: u16,
    thumb: Arc<SlicedProtocol>,
    protocol: ProtocolType,
}

type Finished = Vec<(ImageKey, Result<Built, String>)>;

/// Image protocol state and the rich-block render cache, kept in `ViewState`.
#[derive(Default)]
pub struct ImageState {
    /// `None` until probed, and when images are off or a multiplexer runs (made on the first build then).
    pub picker: Option<Picker>,
    /// Offscreen renders of non-image rich blocks (`RichBlock::render_rows`).
    pub blocks: super::BlockCache,
    cache: HashMap<ImageKey, Entry>,
    /// Builds in flight and when each started.
    building: HashMap<ImageKey, Instant>,
    failed: HashSet<ImageKey>,
    first_wanted: HashMap<ImageKey, Instant>,
    finished: Arc<Mutex<Finished>>,
    workers: OnceLock<Arc<tokio::sync::Semaphore>>,
    requested: HashSet<String>,
    wanted: Vec<String>,
    clock: u64,
    overlay_seen: bool,
    repaint: bool,
    drew_kitty: bool,
    pending_deletes: Vec<u32>,
    defer_overlays: bool,
    deferred: Vec<DeferredRaster>,
    /// Kitty uploads go through tmux's passthrough (the host's multiplexer facts).
    tmux: bool,
}

impl ImageState {
    /// Whether kitty uploads built from now on are wrapped for tmux's passthrough. Thumbnails already built keep the
    /// form they were built in: a change drops them, so they upload again in the new form.
    pub fn set_tmux(&mut self, tmux: bool) -> Option<String> {
        if self.tmux == tmux {
            return None;
        }
        let sequence = self.reset(self.tmux);
        self.tmux = tmux;
        sequence
    }

    /// Builds and uploads every image again (a tmux client attached after the uploads went out): the thumbnails are
    /// dropped, so the next draw builds them anew, and each upload is sent with its first cell. Returns the kitty
    /// delete sequence of the old ones.
    pub fn reupload(&mut self, tmux_passthrough: bool) -> Option<String> {
        self.reset(tmux_passthrough)
    }

    /// The probed protocol, if any.
    pub fn protocol(&self) -> Option<ProtocolType> {
        self.picker.as_ref().map(Picker::protocol_type)
    }

    /// Whether kitty images may be on screen (they must be deleted on exit and session switch).
    pub fn uses_kitty(&self) -> bool {
        self.drew_kitty || self.protocol() == Some(ProtocolType::Kitty)
    }

    /// Notes that an image block is visible and its bytes are not in the store; each asset is asked for once, and
    /// once more each time the store `evicted` its bytes (the store forgets that when the request goes out).
    pub fn want(&mut self, asset_id: &str, evicted: bool) {
        if self.requested.len() >= MAX_TRACKED_IMAGES && !self.requested.contains(asset_id) {
            self.requested.clear();
        }
        let first = self.requested.insert(asset_id.to_string());
        let again = evicted && !self.wanted.iter().any(|wanted| wanted == asset_id);
        if first || again {
            self.wanted.push(asset_id.to_string());
        }
    }

    /// The asset ids to fetch with `Outgoing::AssetRead` (the event loop drains this after every draw).
    pub fn take_wanted(&mut self) -> Vec<String> {
        std::mem::take(&mut self.wanted)
    }

    /// Whether the terminal needs one full repaint (an overlay covering a sixel or iTerm2 image opened or closed);
    /// the event loop clears the terminal when this is true.
    pub fn take_repaint(&mut self) -> bool {
        std::mem::take(&mut self.repaint)
    }

    /// Kitty delete sequences (`\x1b_Ga=d,d=I,i=<id>\x1b\\`) queued by LRU eviction since the last draw.
    pub fn take_deletes(&mut self, tmux_passthrough: bool) -> Vec<String> {
        std::mem::take(&mut self.pending_deletes)
            .into_iter()
            .map(|id| kitty_delete_id(id, tmux_passthrough))
            .collect()
    }

    /// Starts a root frame: Sixel and iTerm2 rasters are deferred until all overlays have registered their rects.
    pub fn begin_frame(&mut self) {
        self.defer_overlays = true;
        self.deferred.clear();
    }

    /// Whether `flush_deferred` needs modal `overlay_rects` on this frame (a deferred Sixel/iTerm2 raster is on
    /// screen, or a prior frame latched `overlay_seen` and is waiting for all overlays to close).
    pub fn needs_overlay_tracking(&self) -> bool {
        !self.deferred.is_empty() || self.overlay_seen
    }

    /// Emits deferred non-occluded Sixel/iTerm2 rasters and triggers a synchronized clear+repaint only on boolean
    /// occlusion transitions (`false -> true` or `true -> false`).
    pub fn flush_deferred(&mut self, overlay_rects: &[Rect], buf: &mut Buffer) {
        self.defer_overlays = false;
        let deferred = std::mem::take(&mut self.deferred);
        if deferred.is_empty() {
            if self.overlay_seen && overlay_rects.is_empty() {
                self.overlay_seen = false;
                self.repaint = true;
            }
            return;
        }
        let mut any_occluded = false;
        let mut raster_proto = None;
        for item in &deferred {
            raster_proto = Some(item.protocol);
            if overlay_rects.iter().any(|rect| rect.intersects(item.area)) {
                any_occluded = true;
            }
        }
        if let Some(proto) = raster_proto {
            self.observe_overlay(any_occluded, proto);
        }
        for item in deferred {
            if overlay_rects.iter().any(|rect| rect.intersects(item.area)) {
                continue;
            }
            let offset = i16::try_from(item.first_row).unwrap_or(i16::MAX);
            SlicedImage::new(&item.thumb, (0, -offset).into()).render(item.area, buf);
        }
    }

    /// The kitty delete-all sequence to write on exit and session switch (wrapped for tmux passthrough).
    pub fn delete_sequence(&self, tmux_passthrough: bool) -> Option<String> {
        self.uses_kitty().then(|| {
            if tmux_passthrough {
                osc::tmux_wrap(osc::KITTY_DELETE_ALL)
            } else {
                osc::KITTY_DELETE_ALL.to_string()
            }
        })
    }

    /// Drops every thumbnail and request (a session switch); returns the kitty delete sequence when needed.
    pub fn reset(&mut self, tmux_passthrough: bool) -> Option<String> {
        let sequence = self.delete_sequence(tmux_passthrough);
        self.cache.clear();
        self.building.clear();
        self.failed.clear();
        self.first_wanted.clear();
        self.requested.clear();
        self.wanted.clear();
        // A previous worker may finish after a new session has reused the same key.
        self.finished = Arc::default();
        self.drew_kitty = false;
        self.pending_deletes.clear();
        self.deferred.clear();
        sequence
    }

    fn observe_overlay(&mut self, occluded: bool, protocol: ProtocolType) {
        if !matches!(protocol, ProtocolType::Iterm2 | ProtocolType::Sixel) {
            return;
        }
        if occluded != self.overlay_seen {
            self.overlay_seen = occluded;
            self.repaint = true;
        }
    }

    /// Moves finished builds into the cache.
    fn poll(&mut self) {
        let finished = match self.finished.lock() {
            Ok(mut guard) => std::mem::take(&mut *guard),
            Err(_) => return,
        };
        for (key, result) in finished {
            // A result for a build `reset` forgot is stale.
            if self.building.remove(&key).is_none() {
                continue;
            }
            match result {
                Ok(built) => self.insert(
                    key,
                    Entry {
                        protocol: Arc::new(built.protocol),
                        bytes: built.bytes,
                        used: 0,
                        kitty_id: built.kitty_id,
                    },
                ),
                Err(_) => {
                    if self.failed.len() >= MAX_TRACKED_IMAGES {
                        self.failed.clear();
                    }
                    self.failed.insert(key);
                }
            }
        }
    }

    fn insert(&mut self, key: ImageKey, mut entry: Entry) {
        self.clock += 1;
        entry.used = self.clock;
        self.first_wanted.remove(&key);
        self.cache.insert(key.clone(), entry);
        loop {
            let total: usize = self.cache.values().map(|entry| entry.bytes).sum();
            if self.cache.len() <= CACHE_ENTRIES && total <= CACHE_BYTES {
                break;
            }
            let oldest = self
                .cache
                .iter()
                .filter(|(candidate, _)| **candidate != key)
                .min_by_key(|(_, entry)| entry.used)
                .map(|(candidate, _)| candidate.clone());
            match oldest {
                Some(oldest) => {
                    if let Some(evicted) = self.cache.remove(&oldest)
                        && let Some(id) = evicted.kitty_id
                    {
                        self.pending_deletes.push(id);
                    }
                    self.first_wanted.remove(&oldest);
                    self.failed.remove(&oldest);
                }
                None => break,
            }
        }
    }

    fn get(&mut self, key: &ImageKey) -> Option<Arc<SlicedProtocol>> {
        self.clock += 1;
        let clock = self.clock;
        let entry = self.cache.get_mut(key)?;
        entry.used = clock;
        Some(Arc::clone(&entry.protocol))
    }

    /// Starts building the thumbnail for `key` once its width has settled. True while a result is still due, so
    /// the caller schedules a frame to poll for it.
    fn ensure(
        &mut self,
        key: &ImageKey,
        payload: &AssetPayload,
        protocol: ProtocolType,
        size: Size,
        now: Instant,
    ) -> bool {
        if self.failed.contains(key) || payload.encoding != "base64" {
            return false;
        }
        if let Some(started) = self.building.get(key) {
            if now.saturating_duration_since(*started) < BUILD_TIMEOUT {
                return true;
            }
            self.building.remove(key);
            self.failed.insert(key.clone());
            return false;
        }
        if self.first_wanted.len() >= MAX_TRACKED_IMAGES && !self.first_wanted.contains_key(key) {
            self.first_wanted
                .retain(|_, started| now.saturating_duration_since(*started) < BUILD_TIMEOUT);
            if self.first_wanted.len() >= MAX_TRACKED_IMAGES {
                self.first_wanted.clear();
            }
        }
        let since = *self.first_wanted.entry(key.clone()).or_insert(now);
        if now.saturating_duration_since(since) < REBUILD_DEBOUNCE && self.has_other_width(key) {
            return true;
        }
        let workers = self
            .workers
            .get_or_init(|| Arc::new(tokio::sync::Semaphore::new(MAX_WORKERS)));
        let Ok(permit) = Arc::clone(workers).try_acquire_owned() else {
            // Retry on the next draw, without copying the payload or queuing another thread.
            return now.saturating_duration_since(since) < BUILD_TIMEOUT;
        };
        self.first_wanted.remove(key);
        let mut picker = self.picker.get_or_insert_with(Picker::halfblocks).clone();
        if picker.protocol_type() != protocol {
            picker.set_protocol_type(protocol);
        }
        let tmux = self.tmux;
        let data = Arc::clone(&payload.data);
        let finished = Arc::clone(&self.finished);
        let worker_key = key.clone();
        let spawned = std::thread::Builder::new()
            .name(WORKER_THREAD.to_string())
            .spawn(move || {
                let _permit = permit;
                let result = guard_panics(|| build(&data, &picker, size, tmux));
                if let Ok(mut guard) = finished.lock() {
                    guard.push((worker_key, result));
                }
            });
        match spawned {
            Ok(_) => {
                self.building.insert(key.clone(), now);
                true
            }
            Err(_) => {
                self.failed.insert(key.clone());
                false
            }
        }
    }

    /// Whether the asset already has a thumbnail at another width (a resize: wait for the width to settle).
    fn has_other_width(&self, key: &ImageKey) -> bool {
        self.cache
            .keys()
            .any(|other| other.asset_id == key.asset_id && other.cols != key.cols)
    }
}

/// Picks the image protocol from the startup `probe::ask` answers, `TIOCGWINSZ` pixel dimensions, and `TERM_PROGRAM`
/// hints without blocking on stdio or spawning a reader thread.
/// Makes no picker when images are off or inside tmux or screen: the picker would change the pane's
/// `allow-passthrough`. Records the protocol and font size for layout.
pub fn probe(
    allowed: bool,
    in_multiplexer: bool,
    answers: &crate::terminal::probe::Answers,
) -> Option<Picker> {
    if !allowed || in_multiplexer {
        return None;
    }
    let (picker, font) = build_picker(
        answers,
        query_winsize_font(),
        env_blacklists_kitty_and_sixel(),
        iterm2_from_env(),
    );
    PROBED.store(protocol_code(picker.protocol_type()), Ordering::Relaxed);
    FONT.store(
        (u32::from(font.width) << 16) | u32::from(font.height),
        Ordering::Relaxed,
    );
    Some(picker)
}

fn build_picker(
    answers: &crate::terminal::probe::Answers,
    winsize_font: Option<(u16, u16)>,
    blacklist_kitty_and_sixel: bool,
    iterm2_env: Option<ProtocolType>,
) -> (Picker, FontSize) {
    let mut picker = Picker::halfblocks();
    let Some((w, h)) = answers
        .cell_size
        .or(winsize_font)
        .filter(|(w, h)| *w > 0 && *h > 0)
    else {
        let font = picker.font_size();
        return (picker, font);
    };
    let capability_proto = if blacklist_kitty_and_sixel {
        None
    } else if answers.kitty_graphics {
        Some(ProtocolType::Kitty)
    } else if answers.sixel {
        Some(ProtocolType::Sixel)
    } else {
        None
    };
    let protocol_type = capability_proto
        .or(iterm2_env)
        .unwrap_or(ProtocolType::Halfblocks);
    picker.set_protocol_type(protocol_type);
    (picker, FontSize::new(w, h))
}

fn env_blacklists_kitty_and_sixel() -> bool {
    std::env::var_os("WEZTERM_EXECUTABLE").is_some_and(|s| !s.is_empty())
        || std::env::var_os("KONSOLE_VERSION").is_some_and(|s| !s.is_empty())
}

fn iterm2_from_env() -> Option<ProtocolType> {
    if std::env::var("TERM_PROGRAM").is_ok_and(|tp| {
        [
            "iTerm",
            "WezTerm",
            "mintty",
            "vscode",
            "Tabby",
            "Hyper",
            "rio",
            "Bobcat",
            "WarpTerminal",
        ]
        .iter()
        .any(|hint| tp.contains(hint))
    }) {
        return Some(ProtocolType::Iterm2);
    }
    if std::env::var("LC_TERMINAL").is_ok_and(|lc| lc.contains("iTerm")) {
        return Some(ProtocolType::Iterm2);
    }
    None
}

#[cfg(unix)]
fn query_winsize_font() -> Option<(u16, u16)> {
    // SAFETY: `winsize` is plain integers, for which all zeros is a valid value.
    let mut ws: libc::winsize = unsafe { std::mem::zeroed() };
    // SAFETY: `TIOCGWINSZ` writes one `winsize` through the pointer, and `ws` outlives the call.
    let rc = unsafe { libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut ws) };
    if rc != 0 || ws.ws_xpixel == 0 || ws.ws_ypixel == 0 || ws.ws_col == 0 || ws.ws_row == 0 {
        return None;
    }
    let w = ws.ws_xpixel / ws.ws_col;
    let h = ws.ws_ypixel / ws.ws_row;
    (w > 0 && h > 0).then_some((w, h))
}

#[cfg(not(unix))]
fn query_winsize_font() -> Option<(u16, u16)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use crate::theme::Theme;

    fn base64_encode(bytes: &[u8]) -> String {
        const TABLE: &[u8; 64] =
            b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut out = String::new();
        for chunk in bytes.chunks(3) {
            let b = [
                chunk[0],
                *chunk.get(1).unwrap_or(&0),
                *chunk.get(2).unwrap_or(&0),
            ];
            let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
            out.push(TABLE[(n >> 18) as usize & 63] as char);
            out.push(TABLE[(n >> 12) as usize & 63] as char);
            out.push(if chunk.len() > 1 {
                TABLE[(n >> 6) as usize & 63] as char
            } else {
                '='
            });
            out.push(if chunk.len() > 2 {
                TABLE[n as usize & 63] as char
            } else {
                '='
            });
        }
        out
    }

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut out = Vec::new();
        let pixels = image::RgbaImage::from_pixel(width, height, image::Rgba([200, 30, 30, 255]));
        let encoded = pixels.write_to(&mut Cursor::new(&mut out), image::ImageFormat::Png);
        assert!(encoded.is_ok(), "{encoded:?}");
        out
    }

    fn asset(id: &str, size: u64) -> Asset {
        Asset {
            id: id.to_string(),
            mime_type: "image/png".to_string(),
            size,
            revision: None,
            name: Some("shot.png".to_string()),
        }
    }

    fn block(id: &str) -> ImageBlock {
        ImageBlock {
            text: String::new(),
            asset: asset(id, 1234),
            pixel_width: None,
            pixel_height: None,
        }
    }

    fn store_with(
        protocol: Option<&str>,
        images: bool,
        asset_id: &str,
        width: u32,
        height: u32,
    ) -> Store {
        let mut store = Store::new();
        store.session.meta.terminal.images = images;
        store.session.meta.terminal.image_protocol = protocol.map(str::to_string);
        if width > 0 {
            store.transcript.assets.insert(
                asset_id.to_string(),
                AssetPayload {
                    asset: asset(asset_id, 10),
                    encoding: "base64".to_string(),
                    data: base64_encode(&png(width, height)).into(),
                },
            );
        }
        store
    }

    fn row_text(buf: &Buffer, y: u16) -> String {
        (0..buf.area.width)
            .map(|x| buf[(x, y)].symbol().to_string())
            .collect::<String>()
            .trim_end()
            .to_string()
    }

    fn kitty_view() -> ViewState {
        let mut view = ViewState::new();
        view.images.picker = Some(Picker::halfblocks());
        view
    }

    #[test]
    fn base64_round_trips_and_rejects_garbage() {
        let data: Vec<u8> = (0u8..=255).collect();
        assert_eq!(base64_decode(&base64_encode(&data)), Some(data));
        assert_eq!(base64_decode("QUJD\nREVG"), Some(b"ABCDEF".to_vec()));
        assert_eq!(base64_decode("a!b"), None);
    }

    #[test]
    fn thumbnails_fill_the_ts_box() {
        let font = FontSize::new(8, 16);
        // `min(width - 2, imageWidthCells)` columns, rows square in pixels.
        assert_eq!(thumb_bounds(80, 60, font), (60, 30));
        assert_eq!(thumb_bounds(22, 60, font), (20, 10));
        assert_eq!(thumb_bounds(2, 60, font), (1, 1));
        assert_eq!(thumb_bounds(0, 60, font), (1, 1));
        // The setting narrows the box, or widens it up to the terminal and the ceiling.
        assert_eq!(thumb_bounds(80, 30, font), (30, 15));
        assert_eq!(thumb_bounds(120, 100, font), (100, 50));
        assert_eq!(thumb_bounds(120, 0, font), (1, 1));
        assert_eq!(thumb_bounds(u16::MAX, u16::MAX, font).0, THUMB_COLS_CEILING);
        // Limited by width: 800x600 at 60 columns is 22.5 rows, rounded up.
        assert_eq!(thumb_cells(800, 600, 60, 30, font, false), (60, 23));
        // Small images grow to the box, as the TS image does.
        assert_eq!(thumb_cells(16, 16, 60, 30, font, false), (60, 30));
        // Wide panoramas take one row; tall images are limited by rows.
        assert_eq!(thumb_cells(4000, 100, 60, 30, font, false), (60, 1));
        assert_eq!(thumb_cells(100, 4000, 60, 30, font, false), (2, 30));
        assert_eq!(thumb_cells(0, 0, 0, 0, font, false), (1, 1));
    }

    #[test]
    fn kitty_picks_the_less_distorted_row_count() {
        // 9x18 cells (the TS default): 1000x570 at 60 columns is 17.1 ideal rows; 18 is the ceiling, 17 is closer.
        let font = FontSize::new(9, 18);
        assert_eq!(thumb_cells(1000, 570, 60, 30, font, false), (60, 18));
        assert_eq!(thumb_cells(1000, 570, 60, 30, font, true), (60, 17));
        // Limited by rows instead: the column count is the one adjusted (11.4 ideal: 12 is the ceiling, 11 closer).
        assert_eq!(thumb_cells(570, 1000, 60, 10, font, false), (12, 10));
        assert_eq!(thumb_cells(570, 1000, 60, 10, font, true), (11, 10));
    }

    #[test]
    fn label_is_the_attachment_fallback_without_controls() {
        assert_eq!(
            block("a").label(),
            "[Image attachment: shot.png, 1234 bytes]"
        );
        let mut hostile = block("b");
        hostile.asset.name = Some("x\u{1b}]52;c;Zm9v\u{7}y.png".to_string());
        assert_eq!(hostile.label(), "[Image attachment: xy.png, 1234 bytes]");
    }

    #[test]
    fn inline_protocol_follows_host_meta() {
        let mut terminal = HostTerminal::default();
        assert_eq!(inline_protocol(&terminal), None);
        terminal.images = true;
        terminal.image_protocol = Some("kitty".to_string());
        assert_eq!(inline_protocol(&terminal), Some(ProtocolType::Kitty));
        terminal.image_protocol = Some("iterm2".to_string());
        assert_eq!(inline_protocol(&terminal), Some(ProtocolType::Iterm2));
        terminal.image_protocol = Some("sixel".to_string());
        assert_eq!(inline_protocol(&terminal), Some(ProtocolType::Sixel));
        terminal.images = false;
        assert_eq!(inline_protocol(&terminal), None);
    }

    #[test]
    fn probing_with_images_off_or_in_a_multiplexer_makes_no_picker() {
        let answers = crate::terminal::probe::Answers::default();
        assert!(probe(false, false, &answers).is_none());
        assert!(probe(true, true, &answers).is_none());
        assert!(probe(false, true, &answers).is_none());
    }

    #[test]
    fn height_comes_from_the_encoded_header_once_fetched() {
        let theme = Theme::default();
        let before = store_with(Some("kitty"), true, "img-h", 0, 0);
        let ctx = Ctx::new(&before, &theme, Instant::now(), 0.0);
        assert_eq!(block("img-h").height(&ctx, 80), 1);
        let after = store_with(Some("kitty"), true, "img-h", 800, 600);
        let ctx = Ctx::new(&after, &theme, Instant::now(), 0.0);
        // 10x20 cells: 60 columns of an 800x600 image are 22.5 rows.
        assert_eq!(block("img-h").height(&ctx, 80), 23);
        assert_eq!(block("img-h").height(&ctx, 20), 7);
        // Without images enabled the fallback text is the whole block.
        let off = store_with(Some("kitty"), false, "img-h", 800, 600);
        let ctx = Ctx::new(&off, &theme, Instant::now(), 0.0);
        assert_eq!(block("img-h").height(&ctx, 80), 1);
    }

    #[test]
    fn the_image_box_follows_the_image_width_setting() {
        let theme = Theme::default();
        let mut store = store_with(Some("kitty"), true, "img-w", 800, 600);
        let rows_at = |store: &Store, width: u16| {
            let ctx = Ctx::new(store, &theme, Instant::now(), 0.0);
            block("img-w").height(&ctx, width)
        };
        // 10x20 cells: 800x600 is 22.5 rows at 60 columns, 15 at 40 and 45 at 120.
        assert_eq!(rows_at(&store, 200), 23);
        store.session.meta.settings.image_width_cells = 40;
        assert_eq!(rows_at(&store, 200), 15);
        store.session.meta.settings.image_width_cells = 120;
        assert_eq!(rows_at(&store, 200), 45);
        // The terminal still bounds it, and a setting past the ceiling or below one cell draws.
        assert_eq!(rows_at(&store, 62), 23);
        store.session.meta.settings.image_width_cells = u16::MAX;
        assert!(rows_at(&store, u16::MAX) > 1);
        store.session.meta.settings.image_width_cells = 0;
        assert!(rows_at(&store, 80) >= 1);
    }

    #[test]
    fn fallback_text_is_padded_wraps_and_leaves_the_pointer_to_the_transcript() {
        let store = store_with(None, false, "img-f", 0, 0);
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        let area = Rect::new(0, 0, 50, 1);
        let mut buf = Buffer::empty(area);
        block("img-f").render(&ctx, area, 0, &mut buf, &mut view);
        assert_eq!(
            row_text(&buf, 0),
            " [Image attachment: shot.png, 1234 bytes]"
        );
        assert_eq!(buf[(1, 0)].fg, theme.fg(Token::Dim));
        assert!(view.interact.regions().is_empty());
        // Scrolled past the only row: nothing to draw.
        let mut buf = Buffer::empty(area);
        block("img-f").render(&ctx, area, 1, &mut buf, &mut view);
        assert_eq!(row_text(&buf, 0), "");
        // Narrow: the text wraps and the block grows; every row stays inside the width.
        let image = block("img-f");
        let height = image.height(&ctx, 16);
        assert!(height > 1, "{height}");
        let area = Rect::new(0, 0, 16, height);
        let mut buf = Buffer::empty(area);
        image.render(&ctx, area, 0, &mut buf, &mut view);
        let rows: Vec<String> = (0..height).map(|y| row_text(&buf, y)).collect();
        assert!(rows.iter().all(|row| row.starts_with(' ')), "{rows:?}");
        assert_eq!(
            rows.iter()
                .map(|row| row.trim())
                .collect::<Vec<_>>()
                .join(" "),
            "[Image attachment: shot.png, 1234 bytes]"
        );
        // A scrolled fallback draws its remaining rows from the top of the area.
        let mut part = Buffer::empty(Rect::new(0, 0, 16, 1));
        image.render(&ctx, Rect::new(0, 0, 16, 1), 1, &mut part, &mut view);
        assert_eq!(row_text(&part, 0), rows[1]);
        // One column wide: no padding, still no panic.
        let mut tiny = Buffer::empty(Rect::new(0, 0, 1, 1));
        image.render(&ctx, Rect::new(0, 0, 1, 1), 0, &mut tiny, &mut view);
        assert_eq!(row_text(&tiny, 0), "[");
    }

    #[test]
    fn a_wide_character_name_stays_inside_the_width() {
        let store = store_with(None, false, "img-cjk", 0, 0);
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        let mut image = block("img-cjk");
        image.asset.name = Some("スクリーンショット🙂.png".to_string());
        // The visible text of a row (a wide glyph's trailing cell skipped).
        let visible = |buf: &Buffer, y: u16| -> String {
            let mut text = String::new();
            let mut x = 0;
            while x < buf.area.width {
                let symbol = buf[(x, y)].symbol();
                text.push_str(symbol);
                x += u16::try_from(crate::text::str_width(symbol))
                    .unwrap_or(1)
                    .max(1);
            }
            text
        };
        for width in [6u16, 11, 40] {
            let height = image.height(&ctx, width);
            let area = Rect::new(0, 0, width, height);
            let mut buf = Buffer::empty(area);
            image.render(&ctx, area, 0, &mut buf, &mut view);
            let rows: Vec<String> = (0..height).map(|y| visible(&buf, y)).collect();
            assert!(
                rows.iter()
                    .all(|row| crate::text::str_width(row) <= usize::from(width)),
                "{width}: {rows:?}"
            );
            let text: String = rows.iter().map(|row| row.trim()).collect();
            assert!(
                text.contains("スクリーンショット🙂.png"),
                "{width}: {text:?}"
            );
        }
    }

    #[test]
    fn a_visible_image_asks_for_its_bytes_once() {
        let store = store_with(Some("kitty"), true, "img-w", 0, 0);
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = kitty_view();
        let area = Rect::new(0, 0, 50, 1);
        let mut buf = Buffer::empty(area);
        for _ in 0..3 {
            block("img-w").render(&ctx, area, 0, &mut buf, &mut view);
        }
        assert_eq!(view.images.take_wanted(), vec!["img-w".to_string()]);
        assert!(view.images.take_wanted().is_empty());
        // Waiting for bytes is not a reason to wake up.
        assert_eq!(view.next_frame, None);
    }

    fn render_until_drawn(
        block: &ImageBlock,
        ctx: &Ctx<'_>,
        area: Rect,
        first_row: u16,
        view: &mut ViewState,
    ) -> Buffer {
        for _ in 0..200 {
            let mut buf = Buffer::empty(area);
            block.render(ctx, area, first_row, &mut buf, view);
            let drawn = (0..area.height).any(|y| row_text(&buf, y).contains('\u{10EEEE}'));
            if drawn {
                return buf;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Buffer::empty(area)
    }

    #[test]
    fn builds_off_thread_and_draws_kitty_placeholders() {
        let store = store_with(Some("kitty"), true, "img-k", 400, 300);
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = kitty_view();
        let image = block("img-k");
        let rows = image.height(&ctx, 40);
        assert!(rows > 1);
        let area = Rect::new(0, 0, 40, rows);
        let buf = render_until_drawn(&image, &ctx, area, 0, &mut view);
        assert!(
            row_text(&buf, 0).contains('\u{10EEEE}'),
            "{:?}",
            row_text(&buf, 0)
        );
        assert!(row_text(&buf, rows - 1).contains('\u{10EEEE}'));
        assert!(view.images.uses_kitty());
        assert_eq!(
            view.images.delete_sequence(false).as_deref(),
            Some(osc::KITTY_DELETE_ALL)
        );
        assert!(
            view.images
                .delete_sequence(true)
                .is_some_and(|sequence| sequence.starts_with("\x1bPtmux;"))
        );
        // Drawn: no more frames are requested for it.
        view.next_frame = None;
        let mut buf = Buffer::empty(area);
        image.render(&ctx, area, 0, &mut buf, &mut view);
        assert_eq!(view.next_frame, None);
    }

    /// Every symbol of the buffer that carries an upload (`\x1b_G…` raw, or inside a tmux envelope).
    fn uploads(buf: &Buffer) -> Vec<String> {
        buf.content()
            .iter()
            .map(|cell| cell.symbol().to_string())
            .filter(|symbol| symbol.contains("_G"))
            .collect()
    }

    #[test]
    fn inside_tmux_the_upload_goes_through_the_passthrough_envelope() {
        let store = store_with(Some("kitty"), true, "img-t", 400, 300);
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = kitty_view();
        assert_eq!(view.images.set_tmux(true), None, "nothing was drawn yet");
        let image = block("img-t");
        let rows = image.height(&ctx, 40);
        let area = Rect::new(0, 0, 40, rows);
        let buf = render_until_drawn(&image, &ctx, area, 0, &mut view);
        let sent = uploads(&buf);
        assert_eq!(sent.len(), 1, "{sent:?}");
        assert!(sent[0].contains("\x1bPtmux;"), "{:?}", sent[0]);
    }

    #[test]
    fn a_repaint_does_not_upload_again_but_a_reupload_does() {
        let store = store_with(Some("kitty"), true, "img-r", 400, 300);
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = kitty_view();
        let image = block("img-r");
        let rows = image.height(&ctx, 40);
        let area = Rect::new(0, 0, 40, rows);
        let first = render_until_drawn(&image, &ctx, area, 0, &mut view);
        assert_eq!(uploads(&first).len(), 1);
        // A full repaint redraws every cell, and the upload stays with the first one only.
        let mut again = Buffer::empty(area);
        image.render(&ctx, area, 0, &mut again, &mut view);
        assert!(uploads(&again).is_empty(), "{:?}", uploads(&again));
        // After a re-attach the pictures are built and sent again.
        assert!(view.images.reupload(true).is_some());
        let third = render_until_drawn(&image, &ctx, area, 0, &mut view);
        assert_eq!(uploads(&third).len(), 1);
    }

    #[test]
    fn a_partly_scrolled_image_draws_only_its_visible_rows() {
        let store = store_with(Some("kitty"), true, "img-p", 400, 300);
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = kitty_view();
        let image = block("img-p");
        let rows = image.height(&ctx, 40);
        let full = Rect::new(0, 0, 40, rows);
        let _ = render_until_drawn(&image, &ctx, full, 0, &mut view);
        let visible = Rect::new(0, 0, 40, rows - 3);
        let mut buf = Buffer::empty(visible);
        image.render(&ctx, visible, 3, &mut buf, &mut view);
        assert!(row_text(&buf, 0).contains('\u{10EEEE}'));
        assert!(row_text(&buf, rows - 4).contains('\u{10EEEE}'));
    }

    #[test]
    fn undecodable_bytes_fall_back_without_retrying_forever() {
        let mut store = store_with(Some("kitty"), true, "img-bad", 0, 0);
        store.transcript.assets.insert(
            "img-bad".to_string(),
            AssetPayload {
                asset: asset("img-bad", 3),
                encoding: "base64".to_string(),
                data: base64_encode(b"not an image").into(),
            },
        );
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = kitty_view();
        let mut image = block("img-bad");
        image.pixel_width = Some(40);
        image.pixel_height = Some(40);
        let area = Rect::new(0, 0, 50, 3);
        for _ in 0..50 {
            let mut buf = Buffer::empty(area);
            view.next_frame = None;
            image.render(&ctx, area, 0, &mut buf, &mut view);
            if view.images.failed.len() == 1 {
                assert!(row_text(&buf, 0).starts_with(" [Image attachment"));
                // Failed: the screen goes idle.
                view.next_frame = None;
                image.render(&ctx, area, 0, &mut buf, &mut view);
                assert_eq!(view.next_frame, None);
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("the build never failed");
    }

    #[test]
    fn session_switch_isolates_old_completions_and_keeps_the_worker_limit() {
        let mut state = ImageState::default();
        let old = Arc::clone(&state.finished);
        let workers = Arc::new(tokio::sync::Semaphore::new(MAX_WORKERS));
        let _busy = workers.try_acquire_many(MAX_WORKERS as u32).unwrap();
        state.workers.set(Arc::clone(&workers)).unwrap();
        state.reset(false);
        let key = ImageKey {
            asset_id: "same".into(),
            revision: None,
            cols: 4,
            protocol: 1,
        };
        let payload = AssetPayload {
            asset: asset("same", 3),
            encoding: "base64".into(),
            data: Arc::from(""),
        };
        let now = Instant::now();
        let size = Size::new(4, 2);
        assert!(state.ensure(&key, &payload, ProtocolType::Kitty, size, now));
        assert!(state.building.is_empty());
        assert!(!state.ensure(
            &key,
            &payload,
            ProtocolType::Kitty,
            size,
            now + BUILD_TIMEOUT
        ));
        state.building.insert(key.clone(), now);
        old.lock().unwrap().push((key.clone(), Err("old".into())));
        state.poll();
        assert!(state.building.contains_key(&key));
        assert!(!state.failed.contains(&key));
    }

    #[test]
    fn a_build_that_never_reports_times_out_and_stops_polling() {
        let mut state = ImageState::default();
        let key = ImageKey {
            asset_id: "stuck".to_string(),
            revision: None,
            cols: 4,
            protocol: 1,
        };
        let payload = AssetPayload {
            asset: asset("stuck", 3),
            encoding: "base64".to_string(),
            data: Arc::from(""),
        };
        let start = Instant::now();
        // A worker that never answers (its result is lost).
        state.building.insert(key.clone(), start);
        let size = Size::new(4, 2);
        assert!(state.ensure(&key, &payload, ProtocolType::Kitty, size, start));
        let later = start + BUILD_TIMEOUT + Duration::from_millis(1);
        assert!(!state.ensure(&key, &payload, ProtocolType::Kitty, size, later));
        assert!(state.failed.contains(&key));
        assert!(!state.ensure(&key, &payload, ProtocolType::Kitty, size, later));
    }

    #[test]
    fn a_panicking_build_reports_a_failure() {
        let failed: Result<(), String> = guard_panics(|| panic!("decoder bug"));
        assert_eq!(failed, Err("thumbnail build panicked".to_string()));
        assert_eq!(guard_panics(|| Ok::<_, String>(3)), Ok(3));
    }

    #[test]
    fn decode_respects_the_allocation_cap() {
        let bytes = png(64, 64);
        assert!(decode_limited(&bytes, DECODE_MAX_BYTES).is_ok());
        assert!(decode_limited(&bytes, 1024).is_err());
        assert!(decode_limited(b"junk", DECODE_MAX_BYTES).is_err());
    }

    #[test]
    fn the_cache_keeps_at_most_sixteen_entries_dropping_the_oldest() {
        let picker = Picker::halfblocks();
        let mut state = ImageState::default();
        let key = |index: usize| ImageKey {
            asset_id: format!("a{index}"),
            revision: None,
            cols: 4,
            protocol: 0,
        };
        for index in 0..CACHE_ENTRIES + 4 {
            let protocol = SlicedProtocol::new(&picker, image::DynamicImage::new_rgba8(8, 8), None);
            let Ok(protocol) = protocol else {
                panic!("halfblocks build");
            };
            state.insert(
                key(index),
                Entry {
                    protocol: Arc::new(protocol),
                    bytes: 1024,
                    used: 0,
                    kitty_id: None,
                },
            );
            // Keep the first entry hot.
            let _ = state.get(&key(0));
        }
        assert_eq!(state.cache.len(), CACHE_ENTRIES);
        assert!(state.cache.contains_key(&key(0)));
        assert!(!state.cache.contains_key(&key(1)));
    }

    #[test]
    fn the_cache_drops_entries_over_the_byte_budget() {
        let picker = Picker::halfblocks();
        let mut state = ImageState::default();
        for index in 0..3 {
            let Ok(protocol) =
                SlicedProtocol::new(&picker, image::DynamicImage::new_rgba8(8, 8), None)
            else {
                panic!("halfblocks build");
            };
            state.insert(
                ImageKey {
                    asset_id: format!("big{index}"),
                    revision: None,
                    cols: 4,
                    protocol: 0,
                },
                Entry {
                    protocol: Arc::new(protocol),
                    bytes: CACHE_BYTES / 2 + 1,
                    used: 0,
                    kitty_id: None,
                },
            );
        }
        assert_eq!(state.cache.len(), 1);
    }

    #[test]
    fn closing_an_overlay_over_a_sixel_or_iterm_image_asks_for_one_repaint() {
        let mut state = ImageState::default();
        // Edge false -> true asks for one repaint; steady true asks for none.
        state.observe_overlay(true, ProtocolType::Iterm2);
        assert!(state.take_repaint());
        state.observe_overlay(true, ProtocolType::Iterm2);
        assert!(!state.take_repaint());
        // Edge true -> false asks for one repaint; steady false asks for none.
        state.observe_overlay(false, ProtocolType::Iterm2);
        assert!(state.take_repaint());
        state.observe_overlay(false, ProtocolType::Iterm2);
        assert!(!state.take_repaint());
        // Kitty placeholders are ordinary cells: no repaint.
        state.observe_overlay(true, ProtocolType::Kitty);
        state.observe_overlay(false, ProtocolType::Kitty);
        assert!(!state.take_repaint());
    }

    #[test]
    fn reset_forgets_requests_and_reports_the_kitty_delete() {
        let mut state = ImageState::default();
        state.want("x", false);
        state.drew_kitty = true;
        assert_eq!(state.reset(false).as_deref(), Some(osc::KITTY_DELETE_ALL));
        assert!(state.take_wanted().is_empty());
        state.want("x", false);
        assert_eq!(state.take_wanted(), vec!["x".to_string()]);
        assert_eq!(state.reset(false), None);
    }

    #[test]
    fn an_evicted_image_is_asked_for_again_once_per_draw() {
        let mut state = ImageState::default();
        state.want("x", false);
        assert_eq!(state.take_wanted(), ["x"]);
        // Drawn again while its bytes are under way: nothing more.
        state.want("x", false);
        assert!(state.take_wanted().is_empty());
        // The store dropped the bytes: two blocks of one draw ask once.
        state.want("x", true);
        state.want("x", true);
        assert_eq!(state.take_wanted(), ["x"]);
    }

    #[test]
    fn v14_kitty_lru_eviction_emits_four_a_d_deletes_when_20_images_cycle() {
        let picker = Picker::halfblocks();
        let mut state = ImageState::default();
        for index in 1u32..=20 {
            let Ok(protocol) =
                SlicedProtocol::new(&picker, image::DynamicImage::new_rgba8(8, 8), None)
            else {
                panic!("protocol build");
            };
            state.insert(
                ImageKey {
                    asset_id: format!("k{index}"),
                    revision: None,
                    cols: 4,
                    protocol: protocol_code(ProtocolType::Kitty),
                },
                Entry {
                    protocol: Arc::new(protocol),
                    bytes: 1024,
                    used: 0,
                    kitty_id: Some(index),
                },
            );
        }
        assert_eq!(state.cache.len(), CACHE_ENTRIES);
        let deletes = state.take_deletes(false);
        assert_eq!(deletes.len(), 4, "20 - 16 = 4 evicted Kitty entries");
        for (i, seq) in deletes.iter().enumerate() {
            let expected = format!("\x1b_Ga=d,d=I,i={}\x1b\\", i + 1);
            assert_eq!(seq, &expected);
        }
        assert!(state.take_deletes(false).is_empty());
    }

    #[test]
    fn v14_sixel_iterm_deferred_occlusion_suppresses_raster_and_repaints_on_edges_only() {
        let mut picker = Picker::halfblocks();
        picker.set_protocol_type(ProtocolType::Iterm2);
        let Ok(protocol) = SlicedProtocol::new(&picker, image::DynamicImage::new_rgba8(8, 8), None)
        else {
            panic!("iterm2 build");
        };
        let thumb = Arc::new(protocol);
        let img_rect = Rect::new(0, 2, 10, 4);
        let overlay = Rect::new(4, 3, 20, 6);
        let mut state = ImageState::default();

        // Frame 1: occluded by overlay -> 0 raster escapes written, repaint edge false -> true fires.
        let mut buf = Buffer::empty(Rect::new(0, 0, 40, 12));
        state.begin_frame();
        state.deferred.push(DeferredRaster {
            area: img_rect,
            first_row: 0,
            thumb: thumb.clone(),
            protocol: ProtocolType::Iterm2,
        });
        state.flush_deferred(&[overlay], &mut buf);
        assert!(
            !buf[(0, 2)].symbol().contains('\x1b'),
            "occluded iTerm2 raster must not emit escape bytes"
        );
        assert!(
            state.take_repaint(),
            "edge false -> true must request repaint"
        );

        // Frame 2: still occluded -> steady true requests 0 repaints.
        state.begin_frame();
        state.deferred.push(DeferredRaster {
            area: img_rect,
            first_row: 0,
            thumb: thumb.clone(),
            protocol: ProtocolType::Iterm2,
        });
        state.flush_deferred(&[overlay], &mut buf);
        assert!(!state.take_repaint(), "steady true must not repaint");

        // Frame 3: overlay closed -> raster emits and edge true -> false requests repaint.
        state.begin_frame();
        state.deferred.push(DeferredRaster {
            area: img_rect,
            first_row: 0,
            thumb,
            protocol: ProtocolType::Iterm2,
        });
        state.flush_deferred(&[], &mut buf);
        assert!(
            state.take_repaint(),
            "edge true -> false must request repaint"
        );
    }

    #[test]
    fn build_picker_selects_protocol_and_falls_back_without_font_size() {
        let mut kitty = crate::terminal::probe::Answers::default();
        kitty.kitty_graphics = true;
        kitty.cell_size = Some((9, 18));
        let (picker, font) = build_picker(&kitty, None, false, Some(ProtocolType::Iterm2));
        assert_eq!(picker.protocol_type(), ProtocolType::Kitty);
        assert_eq!((font.width, font.height), (9, 18));

        // WezTerm/Konsole blacklist ignores Kitty/Sixel and uses the iTerm2 env fallback.
        let (wezterm, _) = build_picker(&kitty, None, true, Some(ProtocolType::Iterm2));
        assert_eq!(wezterm.protocol_type(), ProtocolType::Iterm2);

        // Sixel wins over env hint when Kitty is absent.
        let mut sixel = crate::terminal::probe::Answers::default();
        sixel.sixel = true;
        let (s, font) = build_picker(&sixel, Some((8, 16)), false, Some(ProtocolType::Iterm2));
        assert_eq!(s.protocol_type(), ProtocolType::Sixel);
        assert_eq!((font.width, font.height), (8, 16));

        // Without pixel font dimensions from either 16t or TIOCGWINSZ, Halfblocks is used.
        let mut no_font_answers = crate::terminal::probe::Answers::default();
        no_font_answers.kitty_graphics = true;
        let (no_font, _) = build_picker(&no_font_answers, None, false, Some(ProtocolType::Iterm2));
        assert_eq!(no_font.protocol_type(), ProtocolType::Halfblocks);
    }
}
