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

fn push_string(out: &mut String, text: &str) {
    match serde_json::to_string(text) {
        Ok(encoded) => out.push_str(&encoded),
        Err(_) => out.push_str("\"\""),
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
    let mut out = String::new();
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
                Value::Number(number) => out.push_str(&number_text(number)),
                Value::String(text) => push_string(&mut out, text),
                Value::Array(items) => {
                    if items.is_empty() {
                        out.push_str("[]");
                        continue;
                    }
                    out.push('[');
                    stack.push(Step::Raw("]"));
                    for (index, item) in items.iter().enumerate().rev() {
                        stack.push(Step::Val(item));
                        if index > 0 {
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
                    let entries: Vec<(&String, &Value)> = map.iter().collect();
                    for (index, (key, item)) in entries.into_iter().enumerate().rev() {
                        stack.push(Step::Val(item));
                        stack.push(Step::Key(key));
                        if index > 0 {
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
}
