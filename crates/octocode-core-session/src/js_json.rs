//! `JSON.stringify` compatible serialization: the text a session line holds must equal what the TypeScript writer
//! produced, so numbers use ECMAScript's `Number::toString` layout (serde's shortest form differs for exponents) and
//! serialization never recurses, so a value nested past the stack still serializes.

use serde_json::{Number, Value};

/// UTF-16 code units of `text`: the length JavaScript reports.
#[must_use]
pub fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

/// A finite `f64` as ECMAScript `Number::toString` writes it.
fn js_f64(value: f64) -> String {
    if value == 0.0 {
        return "0".to_owned();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    // Shortest round-trip digits: `d.ddde<exp>`.
    let sci = format!("{:e}", value.abs());
    let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = i32::try_from(digits.len()).unwrap_or(i32::MAX);
    let n = exp.parse::<i32>().unwrap_or(0) + 1;
    let body = if k <= n && n <= 21 {
        format!(
            "{digits}{}",
            "0".repeat(usize::try_from(n - k).unwrap_or(0))
        )
    } else if 0 < n && n <= 21 {
        let at = usize::try_from(n).unwrap_or(0);
        format!("{}.{}", &digits[..at], &digits[at..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{digits}", "0".repeat(usize::try_from(-n).unwrap_or(0)))
    } else {
        let e = n - 1;
        let tail = if e < 0 {
            format!("e-{}", -e)
        } else {
            format!("e+{e}")
        };
        if k == 1 {
            format!("{digits}{tail}")
        } else {
            format!("{}.{}{tail}", &digits[..1], &digits[1..])
        }
    };
    format!("{sign}{body}")
}

fn number_text(number: &Number) -> String {
    if let Some(int) = number.as_i64() {
        return int.to_string();
    }
    if let Some(int) = number.as_u64() {
        return int.to_string();
    }
    number.as_f64().map_or_else(|| "null".to_owned(), js_f64)
}

fn push_number(out: &mut String, number: &Number) {
    use std::fmt::Write as _;
    if let Some(int) = number.as_i64() {
        let _ = write!(out, "{int}");
        return;
    }
    if let Some(int) = number.as_u64() {
        let _ = write!(out, "{int}");
        return;
    }
    match number.as_f64() {
        Some(value) => out.push_str(&js_f64(value)),
        None => out.push_str("null"),
    }
}

fn push_string(out: &mut String, text: &str) {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    out.push('"');
    let bytes = text.as_bytes();
    let mut start = 0;
    for (i, &byte) in bytes.iter().enumerate() {
        let escape = match byte {
            b'"' => "\\\"",
            b'\\' => "\\\\",
            0x08 => "\\b",
            0x09 => "\\t",
            0x0a => "\\n",
            0x0c => "\\f",
            0x0d => "\\r",
            0x00..=0x1f => {
                if start < i {
                    out.push_str(&text[start..i]);
                }
                out.push_str("\\u00");
                out.push(char::from(HEX[usize::from(byte >> 4)]));
                out.push(char::from(HEX[usize::from(byte & 0x0f)]));
                start = i + 1;
                continue;
            }
            _ => continue,
        };
        if start < i {
            out.push_str(&text[start..i]);
        }
        out.push_str(escape);
        start = i + 1;
    }
    if start < bytes.len() {
        out.push_str(&text[start..]);
    }
    out.push('"');
}

fn capacity_hint(root: &Value) -> usize {
    let shallow = |v: &Value| match v {
        Value::Null | Value::Bool(true) => 4,
        Value::Bool(false) => 5,
        Value::Number(_) => 20,
        Value::String(s) => s.len().saturating_add(2),
        Value::Array(a) => 2_usize.saturating_add(a.len().saturating_mul(16)),
        Value::Object(m) => 2_usize.saturating_add(m.len().saturating_mul(24)),
    };
    match root {
        Value::Array(items) => items
            .iter()
            .take(64)
            .fold(2_usize.saturating_add(items.len()), |acc, item| {
                acc.saturating_add(shallow(item))
            }),
        Value::Object(map) => map
            .iter()
            .take(64)
            .fold(2_usize.saturating_add(map.len()), |acc, (k, v)| {
                acc.saturating_add(k.len().saturating_add(3))
                    .saturating_add(shallow(v))
            }),
        other => shallow(other),
    }
}

/// `value` serialized as `JSON.stringify` writes it (no spaces, keys in insertion order).
#[must_use]
pub fn to_js_json(root: &Value) -> String {
    enum Step<'a> {
        Val(&'a Value),
        Raw(&'static str),
        Key(&'a str),
    }
    let mut out = String::with_capacity(capacity_hint(root));
    let mut stack = vec![Step::Val(root)];
    while let Some(step) = stack.pop() {
        match step {
            Step::Raw(text) => out.push_str(text),
            Step::Key(key) => {
                push_string(&mut out, key);
                out.push(':');
            }
            Step::Val(value) => match value {
                Value::Null => out.push_str("null"),
                Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
                Value::Number(number) => push_number(&mut out, number),
                Value::String(text) => push_string(&mut out, text),
                Value::Array(items) => {
                    if items.is_empty() {
                        out.push_str("[]");
                        continue;
                    }
                    out.push('[');
                    stack.push(Step::Raw("]"));
                    let last = items.len() - 1;
                    for (rev_idx, item) in items.iter().rev().enumerate() {
                        stack.push(Step::Val(item));
                        if rev_idx < last {
                            stack.push(Step::Raw(","));
                        }
                    }
                }
                Value::Object(map) => {
                    if map.is_empty() {
                        out.push_str("{}");
                        continue;
                    }
                    out.push('{');
                    stack.push(Step::Raw("}"));
                    let last = map.len() - 1;
                    for (rev_idx, (key, item)) in map.iter().rev().enumerate() {
                        stack.push(Step::Val(item));
                        stack.push(Step::Key(key));
                        if rev_idx < last {
                            stack.push(Step::Raw(","));
                        }
                    }
                }
            },
        }
    }
    out
}

/// Whether two values are the same JSON text: equal, with object keys in the same order.
#[must_use]
pub fn same_json(left: &Value, right: &Value) -> bool {
    let mut stack = vec![(left, right)];
    while let Some((a, b)) = stack.pop() {
        match (a, b) {
            (Value::Array(x), Value::Array(y)) => {
                if x.len() != y.len() {
                    return false;
                }
                stack.extend(x.iter().zip(y.iter()));
            }
            (Value::Object(x), Value::Object(y)) => {
                if x.len() != y.len() {
                    return false;
                }
                for ((kx, vx), (ky, vy)) in x.iter().zip(y.iter()) {
                    if kx != ky {
                        return false;
                    }
                    stack.push((vx, vy));
                }
            }
            (Value::Number(x), Value::Number(y)) => {
                if number_text(x) != number_text(y) {
                    return false;
                }
            }
            (x, y) => {
                if x != y {
                    return false;
                }
            }
        }
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn numbers_follow_ecmascript_layout() {
        let cases = [
            (1e21, "1e+21"),
            (1.5e-7, "1.5e-7"),
            (0.000_001_2, "0.0000012"),
            (0.00001, "0.00001"),
            (123_456_789_012_345_680_000.0, "123456789012345680000"),
            (1e16, "10000000000000000"),
            (-0.5, "-0.5"),
            (0.1, "0.1"),
            (1.25, "1.25"),
        ];
        for (value, expected) in cases {
            assert_eq!(js_f64(value), expected, "{value}");
        }
    }

    #[test]
    fn serializes_without_spaces_in_insertion_order() {
        let value = json!({"b": [1, 2.5, null], "a": "x\ny"});
        assert_eq!(to_js_json(&value), r#"{"b":[1,2.5,null],"a":"x\ny"}"#);
    }

    #[test]
    fn string_escaping_matches_serde_json_across_all_control_and_unicode_chars()
    -> Result<(), serde_json::Error> {
        let mut all = String::new();
        for cp in 0u8..=0x7f {
            all.push(char::from(cp));
        }
        all.push_str("\u{0080}\u{07ff}\u{2028}\u{2029}\u{fffd}שלום😀\"\\/\x08\x0c\n\r\t");
        let obj = json!({
            &all: &all,
            "empty": "",
            "plain": "hello_world",
            "order_z": 1,
            "order_a": -9_007_199_254_740_991_i64,
        });
        assert_eq!(to_js_json(&Value::String(all.clone())), serde_json::to_string(&all)?);
        assert_eq!(to_js_json(&obj), serde_json::to_string(&obj)?);
        Ok(())
    }
}
