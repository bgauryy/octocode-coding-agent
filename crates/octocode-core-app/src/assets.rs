//! Display assets: `ApplicationAssets` (`packages/coding-agent/src/core/application/assets.ts`) with the same ids,
//! revisions, descriptors and limits. A store holds its bytes in memory or, on disk, in files named by id in a private
//! temporary folder that goes with the store; only registered ids are read, never a caller's path.

use crate::normalize::Assets;
use crate::text::utf16_prefix;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;

/// The largest asset, and the most one session stores (`ASSET_BYTES`, `SESSION_BYTES`).
const ASSET_BYTES: usize = 32 * 1024 * 1024;
const SESSION_BYTES: usize = 256 * 1024 * 1024;
/// How many recently written text slots keep their text in memory for `text`.
const RECENT_TEXTS: usize = 8;
/// How much appended text a slot holds back from its file before writing it.
const PENDING_BYTES: usize = 64 * 1024;

/// An asset the store refuses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AssetError(pub String);

impl std::fmt::Display for AssetError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for AssetError {}

struct Stored {
    asset: Value,
    mime_type: String,
    encoding: String,
    /// The bytes, in a memory store.
    value: Option<Vec<u8>>,
    /// A utf8 slot's digest state, which `append` extends.
    hash: Option<Sha256>,
    /// A completed output file of the host, read by the host when the asset is read (`put_output_file`).
    host_file: Option<String>,
}

/// Assets by id.
pub struct AssetStore {
    stored: HashMap<String, Stored>,
    /// Where the bytes go: `None` keeps them in memory.
    disk: Option<Disk>,
    bytes: usize,
    /// Recent text slots by id, with the revision the text belongs to.
    texts: VecDeque<(String, String, String)>,
    /// Appended text a disk store has not written yet, by slot id: an asset is its file followed by this. It goes to
    /// the file in blocks, when the slot finishes or when its text leaves `texts`, not on each delta.
    pending: HashMap<String, Vec<u8>>,
    /// The largest asset and the most a store keeps, in bytes.
    limits: (usize, usize),
}

#[derive(Default)]
struct Disk {
    folder: Option<tempfile::TempDir>,
}

impl Disk {
    fn path(&mut self, id: &str) -> Result<PathBuf, AssetError> {
        if self.folder.is_none() {
            let folder = tempfile::Builder::new()
                .prefix("octocode-application-")
                .tempdir()
                .map_err(|error| {
                    AssetError(format!("Application assets cannot be stored: {error}"))
                })?;
            self.folder = Some(folder);
        }
        let folder = self.folder.as_ref().map(tempfile::TempDir::path);
        Ok(folder.map_or_else(PathBuf::new, |folder| folder.join(id)))
    }
}

fn io_error(error: &std::io::Error) -> AssetError {
    AssetError(format!("Application asset storage failed: {error}"))
}

fn hex_sha256(parts: &[&[u8]]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part);
    }
    hex::encode(hash.finalize())
}

/// The id of the asset a streaming slot replaces in place.
fn slot_id(slot: &str) -> String {
    hex_sha256(&[b"stream:", slot.as_bytes()])
}

/// `Buffer.from(text, "base64")`: base64 or base64url, other characters skipped, decoding stopped at `=`.
fn decode_base64(text: &str) -> Vec<u8> {
    let mut bits = 0u32;
    let mut count = 0;
    let mut out = Vec::with_capacity(text.len() * 3 / 4);
    for byte in text.bytes() {
        let value = match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        bits = (bits << 6) | u32::from(value);
        count += 6;
        if count >= 8 {
            count -= 8;
            out.push(((bits >> count) & 0xff) as u8);
        }
    }
    out
}

impl Default for AssetStore {
    fn default() -> Self {
        Self {
            stored: HashMap::new(),
            disk: None,
            bytes: 0,
            texts: VecDeque::new(),
            pending: HashMap::new(),
            limits: (ASSET_BYTES, SESSION_BYTES),
        }
    }
}

impl AssetStore {
    /// A store that keeps bytes in memory.
    #[must_use]
    pub fn in_memory() -> Self {
        Self::default()
    }

    /// The same store with other limits: the largest asset and the most the store keeps, in bytes.
    #[must_use]
    pub fn with_limits(self, asset: usize, session: usize) -> Self {
        Self {
            limits: (asset, session),
            ..self
        }
    }

    /// A store that writes bytes to files in a private temporary folder, removed with the store.
    #[must_use]
    pub fn on_disk() -> Self {
        Self {
            disk: Some(Disk::default()),
            ..Self::default()
        }
    }

    fn remember(&mut self, id: &str, revision: &str, text: String) {
        self.texts.retain(|(known, _, _)| known != id);
        self.texts
            .push_back((id.to_owned(), revision.to_owned(), text));
        if self.texts.len() > RECENT_TEXTS
            && let Some((evicted, _, _)) = self.texts.pop_front()
        {
            // A failed write keeps the text pending: reads still see it.
            let _ = self.flush(&evicted);
        }
    }

    /// Writes the text held back for `id` to its file.
    fn flush(&mut self, id: &str) -> Result<(), AssetError> {
        let Some(bytes) = self.pending.remove(id) else {
            return Ok(());
        };
        let result = self.write(id, &bytes, true);
        if result.is_err() {
            self.pending.insert(id.to_owned(), bytes);
        }
        result
    }

    /// The bytes of the file of `id` and the text still held back.
    fn file_bytes(&self, id: &str) -> Option<Vec<u8>> {
        let folder = self.disk.as_ref()?.folder.as_ref()?;
        let mut bytes = fs::read(folder.path().join(id)).ok()?;
        if let Some(pending) = self.pending.get(id) {
            bytes.extend_from_slice(pending);
        }
        Some(bytes)
    }

    fn write(&mut self, id: &str, bytes: &[u8], append: bool) -> Result<(), AssetError> {
        let Some(disk) = self.disk.as_mut() else {
            return Ok(());
        };
        let path = disk.path(id)?;
        let mut options = OpenOptions::new();
        options.create(true).write(true);
        if append {
            options.append(true);
        } else {
            options.truncate(true);
        }
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
        options
            .open(path)
            .and_then(|mut file| file.write_all(bytes))
            .map_err(|error| io_error(&error))
    }

    /// The bytes stored under `id`.
    fn bytes_of(&mut self, id: &str) -> Option<Vec<u8>> {
        if let Some(value) = self.stored.get(id)?.value.clone() {
            return Some(value);
        }
        self.disk.as_mut()?.path(id).ok()?;
        self.file_bytes(id)
    }

    /// The mime type and text of the utf8 asset stored under `id`.
    #[must_use]
    pub fn mime_and_text(&self, id: &str) -> Option<(String, String)> {
        let stored = self.stored.get(id)?;
        let text = Assets::text(self, id)?;
        Some((stored.mime_type.clone(), text))
    }

    /// The descriptor stored under `id`.
    #[must_use]
    pub fn get(&self, id: &str) -> Option<&Value> {
        self.stored.get(id).map(|stored| &stored.asset)
    }

    /// The payload of asset `id`: its descriptor, encoding and data.
    pub fn payload(&mut self, id: &str) -> Option<Value> {
        let stored = self.stored.get(id)?;
        let (asset, encoding) = (stored.asset.clone(), stored.encoding.clone());
        if let Some(path) = &stored.host_file {
            // The host holds the authority to read its own output files: it answers with the file's text.
            return Some(json!({ "asset": asset, "encoding": encoding, "hostFile": path }));
        }
        let bytes = self.bytes_of(id)?;
        let data = if encoding == "base64" {
            hex_to_base64(&bytes)
        } else {
            String::from_utf8_lossy(&bytes).into_owned()
        };
        Some(json!({ "asset": asset, "encoding": encoding, "data": data }))
    }

    /// `upload`: an image the user attached, as base64.
    pub fn upload(
        &mut self,
        mime_type: &str,
        data: &str,
        name: Option<&str>,
    ) -> Result<Value, AssetError> {
        const TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/gif", "image/webp"];
        const UPLOAD_BYTES: usize = 20 * 1024 * 1024;
        if !TYPES.contains(&mime_type) {
            return Err(AssetError(
                "Upload a PNG, JPEG, GIF, or WebP image".to_owned(),
            ));
        }
        if data.is_empty() || data.len() > UPLOAD_BYTES.div_ceil(3) * 4 {
            return Err(AssetError(
                "Image must contain data and be at most 20 MiB".to_owned(),
            ));
        }
        if !data.len().is_multiple_of(4)
            || data
                .bytes()
                .any(|byte| !(byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'/' | b'=')))
        {
            return Err(AssetError("Image data must be valid base64".to_owned()));
        }
        let decoded = decode_base64(data);
        if decoded.len() > UPLOAD_BYTES || hex_to_base64(&decoded) != data {
            return Err(AssetError(
                "Image data is invalid or exceeds 20 MiB".to_owned(),
            ));
        }
        self.put(data, mime_type, "base64", name, None)
    }

    /// Releases the digest states of streamed text once streaming finishes.
    pub fn finalize_pending(&mut self) {
        for stored in self.stored.values_mut() {
            stored.hash = None;
        }
        let ids: Vec<String> = self.pending.keys().cloned().collect();
        for id in ids {
            // A failed write keeps the text pending: reads still see it.
            let _ = self.flush(&id);
        }
    }

    /// Forgets every asset and removes the files.
    pub fn clear(&mut self) {
        self.stored.clear();
        self.texts.clear();
        self.pending.clear();
        self.bytes = 0;
        if let Some(disk) = self.disk.as_mut() {
            disk.folder = None;
        }
    }
}

/// Standard base64 of `bytes`, as `Buffer.toString("base64")` writes it.
fn hex_to_base64(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let group = chunk.iter().enumerate().fold(0u32, |group, (at, byte)| {
            group | (u32::from(*byte) << (16 - 8 * at))
        });
        for at in 0..4 {
            if at <= chunk.len() {
                out.push(char::from(
                    ALPHABET[((group >> (18 - 6 * at)) & 63) as usize],
                ));
            } else {
                out.push('=');
            }
        }
    }
    out
}

impl Assets for AssetStore {
    fn put_output_file(&mut self, path: &str, size: u64, slot: &str) -> Result<Value, AssetError> {
        let id = slot_id(slot);
        let revision = hex_sha256(&[path.as_bytes(), b"\0", size.to_string().as_bytes()]);
        let asset =
            json!({ "id": id, "mimeType": "text/plain", "size": size, "revision": revision });
        self.stored.insert(
            id,
            Stored {
                asset: asset.clone(),
                mime_type: "text/plain".to_owned(),
                encoding: "utf8".to_owned(),
                value: None,
                hash: None,
                host_file: Some(path.to_owned()),
            },
        );
        Ok(asset)
    }

    fn put(
        &mut self,
        data: &str,
        mime_type: &str,
        encoding: &str,
        name: Option<&str>,
        slot: Option<&str>,
    ) -> Result<Value, AssetError> {
        let decoded;
        let value: &[u8] = if encoding == "base64" {
            decoded = decode_base64(data);
            &decoded
        } else {
            data.as_bytes()
        };
        if value.len() > self.limits.0 {
            return Err(AssetError(
                "Application asset exceeds the 32 MiB limit".to_owned(),
            ));
        }
        let mut digest = Sha256::new();
        for part in [
            mime_type.as_bytes(),
            b"\0",
            encoding.as_bytes(),
            b"\0",
            value,
        ] {
            digest.update(part);
        }
        let hash = (slot.is_some() && encoding == "utf8").then(|| digest.clone());
        let revision = hex::encode(digest.finalize());
        let id = slot.map_or_else(|| revision.clone(), slot_id);
        let existing = self.stored.get(&id);
        if let Some(existing) = existing
            && (slot.is_none() || existing.asset.get("revision") == Some(&json!(revision)))
        {
            return Ok(existing.asset.clone());
        }
        let existing_size = existing
            .and_then(|existing| existing.asset.get("size"))
            .and_then(Value::as_u64)
            .map_or(0, |size| usize::try_from(size).unwrap_or(0));
        let next = self.bytes - existing_size + value.len();
        if next > self.limits.1 {
            return Err(AssetError(
                "Application session assets exceed the 256 MiB limit".to_owned(),
            ));
        }
        let mut asset = Map::new();
        asset.insert("id".to_owned(), json!(id));
        asset.insert("mimeType".to_owned(), json!(mime_type));
        asset.insert("size".to_owned(), json!(value.len()));
        if slot.is_some() {
            asset.insert("revision".to_owned(), json!(revision));
        }
        if let Some(name) = name.filter(|name| !name.is_empty()) {
            asset.insert("name".to_owned(), json!(utf16_prefix(name, 255)));
        }
        let asset = Value::Object(asset);
        self.pending.remove(&id);
        self.write(&id, value, false)?;
        self.stored.insert(
            id.clone(),
            Stored {
                asset: asset.clone(),
                mime_type: mime_type.to_owned(),
                encoding: encoding.to_owned(),
                value: self.disk.is_none().then(|| value.to_vec()),
                hash,
                host_file: None,
            },
        );
        self.bytes = next;
        if slot.is_some() && encoding == "utf8" {
            self.remember(&id, &revision, data.to_owned());
        }
        Ok(asset)
    }

    fn text(&self, id: &str) -> Option<String> {
        let stored = self.stored.get(id)?;
        if stored.encoding != "utf8" {
            return None;
        }
        let revision = stored.asset.get("revision").and_then(Value::as_str);
        if let Some((_, _, text)) = self.texts.iter().find(|(known, known_revision, _)| {
            known == id && Some(known_revision.as_str()) == revision
        }) {
            return Some(text.clone());
        }
        let bytes = match &stored.value {
            Some(value) => value.clone(),
            None => self.file_bytes(id)?,
        };
        Some(String::from_utf8_lossy(&bytes).into_owned())
    }

    fn text_ref(&self, id: &str) -> Option<&str> {
        let stored = self.stored.get(id)?;
        if stored.encoding != "utf8" {
            return None;
        }
        let revision = stored.asset.get("revision").and_then(Value::as_str);
        if let Some((_, _, text)) = self.texts.iter().find(|(known, known_revision, _)| {
            known == id && Some(known_revision.as_str()) == revision
        }) {
            return Some(text.as_str());
        }
        if let Some(value) = &stored.value
            && let Ok(text) = std::str::from_utf8(value)
        {
            return Some(text);
        }
        None
    }

    fn append(&mut self, slot: &str, data: &str) -> Result<Option<Value>, AssetError> {
        let id = slot_id(slot);
        let Some(stored) = self.stored.get(&id) else {
            return Ok(None);
        };
        let Some(hash) = stored.hash.clone() else {
            return Ok(None);
        };
        let size = stored
            .asset
            .get("size")
            .and_then(Value::as_u64)
            .map_or(0, |size| usize::try_from(size).unwrap_or(0))
            + data.len();
        if size > self.limits.0 || self.bytes + data.len() > self.limits.1 {
            return Ok(None);
        }
        let before = stored
            .asset
            .get("revision")
            .and_then(Value::as_str)
            .map(str::to_owned);
        let mut hash = hash;
        hash.update(data.as_bytes());
        let revision = hex::encode(hash.clone().finalize());
        if self.disk.is_some() {
            let held = self.pending.entry(id.clone()).or_default();
            held.extend_from_slice(data.as_bytes());
            if held.len() >= PENDING_BYTES {
                self.flush(&id)?;
            }
        }
        let appended = data.len();
        let Some(stored) = self.stored.get_mut(&id) else {
            return Ok(None);
        };
        if let Some(value) = stored.value.as_mut() {
            value.extend_from_slice(data.as_bytes());
        }
        stored.hash = Some(hash);
        let Some(asset) = stored.asset.as_object_mut() else {
            return Ok(None);
        };
        asset.insert("size".to_owned(), json!(size));
        asset.insert("revision".to_owned(), json!(revision));
        let asset = stored.asset.clone();
        self.bytes += appended;
        // The cached text grows in place: copying it whole for every delta would cost the length of the message.
        let kept = self.texts.iter().position(|(known, known_revision, _)| {
            known == &id && Some(known_revision.as_str()) == before.as_deref()
        });
        let grown = kept
            .and_then(|at| self.texts.remove(at))
            .map(|(_, _, mut text)| {
                text.push_str(data);
                text
            });
        self.texts.retain(|(known, _, _)| known != &id);
        if let Some(text) = grown {
            self.remember(&id, &revision, text);
        }
        Ok(Some(asset))
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]
    use super::{AssetStore, Assets, PENDING_BYTES, RECENT_TEXTS, slot_id};
    use serde_json::json;
    use std::fs;

    fn stores() -> [AssetStore; 2] {
        [AssetStore::in_memory(), AssetStore::on_disk()]
    }

    #[test]
    fn disk_and_memory_stores_describe_and_return_the_same_assets() {
        let [mut memory, mut disk] = stores();
        for store in [&mut memory, &mut disk] {
            store
                .put("hello", "text/plain", "utf8", Some("n"), None)
                .unwrap();
            store
                .put("aGk=", "image/png", "base64", None, None)
                .unwrap();
        }
        let first = memory
            .put("hello", "text/plain", "utf8", Some("n"), None)
            .unwrap();
        assert_eq!(
            first,
            disk.put("hello", "text/plain", "utf8", Some("n"), None)
                .unwrap()
        );
        let id = first["id"].as_str().unwrap();
        assert_eq!(memory.payload(id), disk.payload(id));
        assert_eq!(disk.payload(id).unwrap()["data"], json!("hello"));
        let image = disk.put("aGk=", "image/png", "base64", None, None).unwrap();
        assert_eq!(
            disk.payload(image["id"].as_str().unwrap()).unwrap()["data"],
            json!("aGk=")
        );
    }

    #[test]
    fn an_appended_slot_equals_the_whole_text_put_at_once() {
        for mut store in stores() {
            store
                .put("ab", "text/plain", "utf8", None, Some("s"))
                .unwrap();
            let grown = store.append("s", "cd\u{1F600}").unwrap().unwrap();
            let [mut other, _] = stores();
            let whole = other
                .put("abcd\u{1F600}", "text/plain", "utf8", None, Some("s"))
                .unwrap();
            assert_eq!(grown, whole);
            let id = grown["id"].as_str().unwrap();
            assert_eq!(store.payload(id).unwrap()["data"], json!("abcd\u{1F600}"));
            assert_eq!(Assets::text(&store, id).as_deref(), Some("abcd\u{1F600}"));
        }
    }

    #[test]
    fn text_past_the_recent_slots_is_read_back_from_its_file() {
        let mut store = AssetStore::on_disk();
        for index in 0..20 {
            store
                .put(
                    &format!("t{index}"),
                    "text/plain",
                    "utf8",
                    None,
                    Some(&format!("slot{index}")),
                )
                .unwrap();
        }
        let first = store
            .put("t0", "text/plain", "utf8", None, Some("slot0"))
            .unwrap();
        assert_eq!(
            Assets::text(&store, first["id"].as_str().unwrap()).as_deref(),
            Some("t0")
        );
    }

    fn file_of(store: &AssetStore, id: &str) -> Vec<u8> {
        let folder = store.disk.as_ref().unwrap().folder.as_ref().unwrap();
        fs::read(folder.path().join(id)).unwrap()
    }

    #[test]
    fn appended_text_reaches_the_file_in_blocks_and_reads_see_all_of_it() {
        let mut store = AssetStore::on_disk();
        let first = store
            .put("", "text/plain", "utf8", None, Some("s"))
            .unwrap();
        let id = first["id"].as_str().unwrap().to_owned();
        let mut whole = String::new();
        for _ in 0..100 {
            store.append("s", "token ").unwrap().unwrap();
            whole.push_str("token ");
        }
        assert!(
            file_of(&store, &id).is_empty(),
            "small deltas are held back"
        );
        assert_eq!(store.payload(&id).unwrap()["data"], json!(whole));
        store.finalize_pending();
        assert_eq!(file_of(&store, &id), whole.as_bytes());
        // A block past the hold-back size is written at once.
        let block = "x".repeat(PENDING_BYTES);
        store
            .put("", "text/plain", "utf8", None, Some("b"))
            .unwrap();
        store.append("b", &block).unwrap().unwrap();
        let big = slot_id("b");
        assert_eq!(file_of(&store, &big).len(), PENDING_BYTES);
    }

    #[test]
    fn text_leaving_the_recent_slots_is_written_and_a_replaced_slot_drops_its_held_text() {
        let mut store = AssetStore::on_disk();
        store
            .put("", "text/plain", "utf8", None, Some("old"))
            .unwrap();
        store.append("old", "held").unwrap().unwrap();
        let old = slot_id("old");
        for index in 0..RECENT_TEXTS {
            store
                .put("", "text/plain", "utf8", None, Some(&format!("n{index}")))
                .unwrap();
        }
        assert_eq!(file_of(&store, &old), b"held");
        assert_eq!(Assets::text(&store, &old).as_deref(), Some("held"));
        store.append("old", " more").unwrap().unwrap();
        let replaced = store
            .put("fresh", "text/plain", "utf8", None, Some("old"))
            .unwrap();
        store.finalize_pending();
        assert_eq!(file_of(&store, &old), b"fresh");
        assert_eq!(
            Assets::text(&store, replaced["id"].as_str().unwrap()).as_deref(),
            Some("fresh")
        );
    }

    #[test]
    fn an_asset_past_the_limit_is_refused() {
        let mut store = AssetStore::in_memory();
        let big = "x".repeat(32 * 1024 * 1024 + 1);
        let error = store
            .put(&big, "text/plain", "utf8", None, None)
            .unwrap_err();
        assert!(error.0.contains("32 MiB"), "{error}");
    }

    #[test]
    fn an_upload_must_be_a_valid_image() {
        let mut store = AssetStore::on_disk();
        assert!(store.upload("text/plain", "aGk=", None).is_err());
        assert!(store.upload("image/png", "", None).is_err());
        assert!(store.upload("image/png", "a*k=", None).is_err());
        assert!(store.upload("image/png", "aGk", None).is_err());
        let asset = store.upload("image/png", "aGk=", Some("a.png")).unwrap();
        assert_eq!(asset["name"], json!("a.png"));
        assert_eq!(asset["size"], json!(2));
    }

    #[test]
    fn a_store_refuses_what_passes_its_session_limit_and_frees_a_replaced_slot() {
        let mut store = AssetStore::in_memory().with_limits(10, 25);
        store
            .put("0123456789", "text/plain", "utf8", None, None)
            .unwrap();
        store
            .put("abcdefghij", "text/plain", "utf8", None, None)
            .unwrap();
        let error = store
            .put("ABCDEFGHIJ", "text/plain", "utf8", None, None)
            .unwrap_err();
        assert!(error.0.contains("256 MiB"), "{error}");
        let error = store
            .put("0123456789A", "text/plain", "utf8", None, None)
            .unwrap_err();
        assert!(error.0.contains("32 MiB"), "{error}");
        // A slot rewritten with other text replaces its size, so it still fits.
        store
            .put("123", "text/plain", "utf8", None, Some("s"))
            .unwrap();
        store
            .put("12", "text/plain", "utf8", None, Some("s"))
            .unwrap();
        assert!(store.append("s", "345").unwrap().is_some());
        assert!(store.append("s", &"x".repeat(20)).unwrap().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn files_are_private_and_go_with_the_store() {
        use std::os::unix::fs::PermissionsExt;
        let mut store = AssetStore::on_disk();
        let asset = store
            .put("secret", "text/plain", "utf8", None, None)
            .unwrap();
        let folder = store
            .disk
            .as_ref()
            .unwrap()
            .folder
            .as_ref()
            .unwrap()
            .path()
            .to_owned();
        let path = folder.join(asset["id"].as_str().unwrap());
        assert_eq!(
            std::fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        store.clear();
        assert!(!folder.exists());
        assert!(store.payload(asset["id"].as_str().unwrap()).is_none());
    }
}
