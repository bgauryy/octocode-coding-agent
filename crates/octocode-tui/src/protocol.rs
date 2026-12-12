//! Typed NDJSON frames between the TypeScript host (bridge) and this client.
//!
//! - `application.rs`: the application contract (`packages/contracts/src/application*.ts`, `content.ts`,
//!   `question.ts`, `tool-progress.ts`), mirrored field for field.
//! - `display.rs`: `ToolDisplay` (`packages/contracts/src/tool-display.ts`).
//! - `host.rs`: every host -> client frame (`HostFrame`), including the bridge frames of `crates/octocode-tui/WIRE.md`.
//! - `client.rs`: every client -> host frame (`ClientFrame`).
//! - `codec.rs`: line decode and encode; a line that fails to decode becomes a `DecodeError`, never a silent drop.
//!
//! Every tagged union decodes an unknown tag to an explicit `Unknown { type_name, raw }` variant, so a newer host
//! never fails a frame by adding a variant; a known tag with a malformed body is a decode error (fail loudly).

/// A tagged union whose unknown tags decode to `Unknown { type_name, raw }`.
///
/// Every known variant is a newtype over a struct, so the generated private `raw` enum can share the variant list.
/// `lenient` additionally turns a malformed known variant into `Unknown` (used where the contract says a client
/// that cannot read a block shows its text instead).
macro_rules! tagged_union {
    (
        $(#[$meta:meta])*
        $vis:vis enum $name:ident, raw $raw:ident, tag $tag:literal $(, $lenient:ident)? {
            $( $(#[$vmeta:meta])* $wire:literal => $variant:ident($inner:ty) ),* $(,)?
        }
    ) => {
        $(#[$meta])*
        $vis enum $name {
            $( $(#[$vmeta])* $variant($inner), )*
            /// A variant this client does not know: `type_name` is the wire tag, `raw` the whole object.
            Unknown {
                type_name: String,
                raw: serde_json::Value,
            },
        }

        #[derive(serde::Deserialize)]
        #[serde(tag = $tag)]
        enum $raw {
            $( #[serde(rename = $wire)] $variant($inner), )*
            #[serde(other)]
            Unknown,
        }

        impl $name {
            /// The wire tag of this value.
            #[cfg(test)]
            #[allow(dead_code, reason = "a test helper: the fixture tests call it for the unions they cover")]
            pub fn tag(&self) -> &str {
                match self {
                    $( Self::$variant(_) => $wire, )*
                    Self::Unknown { type_name, .. } => type_name,
                }
            }
        }

        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                use serde::de::Error as _;
                let value = serde_json::Value::deserialize(deserializer)?;
                let type_name = match value.get($tag) {
                    Some(serde_json::Value::String(name)) => name.clone(),
                    Some(_) => return Err(D::Error::custom(concat!("field `", $tag, "` is not a string"))),
                    None => return Err(D::Error::missing_field($tag)),
                };
                let decoded = <$raw as serde::Deserialize>::deserialize(&value);
                let decoded = tagged_union!(@decoded decoded, $raw, $($lenient)?);
                match decoded {
                    $( Ok($raw::$variant(inner)) => Ok(Self::$variant(inner)), )*
                    Ok($raw::Unknown) => Ok(Self::Unknown { type_name, raw: value }),
                    Err(error) => Err(D::Error::custom(format_args!(
                        concat!("invalid `{}` ", $tag, ": {}"),
                        type_name, error
                    ))),
                }
            }
        }
    };
    (@decoded $decoded:ident, $raw:ident, lenient) => {
        $decoded.or(Ok::<$raw, serde_json::Error>($raw::Unknown))
    };
    (@decoded $decoded:ident, $raw:ident, ) => {
        $decoded
    };
}

/// A string enum whose unknown values decode to `Other(String)` (and encode back unchanged).
macro_rules! string_enum {
    (
        $(#[$meta:meta])*
        $vis:vis enum $name:ident {
            $( $(#[$vmeta:meta])* $wire:literal => $variant:ident ),* $(,)?
        }
    ) => {
        $(#[$meta])*
        $vis enum $name {
            $( $(#[$vmeta])* $variant, )*
            /// A value this client does not know.
            Other(String),
        }

        impl $name {
            /// The wire spelling.
            pub fn as_str(&self) -> &str {
                match self {
                    $( Self::$variant => $wire, )*
                    Self::Other(value) => value,
                }
            }

            /// Parses a wire spelling; unknown values become `Other`.
            pub fn parse(value: &str) -> Self {
                match value {
                    $( $wire => Self::$variant, )*
                    other => Self::Other(other.to_string()),
                }
            }
        }

        impl<'de> serde::Deserialize<'de> for $name {
            fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                let value = <String as serde::Deserialize>::deserialize(deserializer)?;
                Ok(Self::parse(&value))
            }
        }

        impl serde::Serialize for $name {
            fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_str(self.as_str())
            }
        }
    };
}

// The contract mirrors are kept field for field with `packages/contracts` and edited with the host halves of each
// frame (AGENTS.md: TypeScript owns the contract, Rust mirrors it).
pub mod application;
pub mod client;
pub mod codec;
pub mod display;
pub mod extension;
pub mod host;
pub mod marks;
pub mod tree;

pub use application::*;
pub use client::*;
pub use codec::{DecodeError, decode_host_line, encode_client_frame};
pub use display::*;
pub use host::*;
pub use tree::*;

#[cfg(test)]
mod fixtures;
#[cfg(test)]
mod tests;
