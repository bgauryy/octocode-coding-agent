//! Refused credentials read from error text (`isCredentialError`,
//! `packages/ai/src/utils/credential-errors.ts`), for sessions written before error kinds existed.

use fancy_regex::Regex;
use std::sync::LazyLock;

const BAD: &str = r"(?:invalid|incorrect|expired|revoked|not valid)";
const KEY: &str = r"(?:x-)?api[ _-]?key";
const TOKEN_KIND: &str = r"(?:access|refresh|bearer|oauth|auth|security|session|id)";
const CREDENTIALS: &str = r"(?:authentication[ _-])?credentials?";

/// An HTTP status code standing alone: not digits inside a larger number, an index or an id.
fn status(code: &str) -> String {
    format!(r"(?<![A-Za-z0-9.]){code}(?![A-Za-z0-9]|\.\d)")
}

fn compile(parts: &[String], flags: &str) -> Option<Regex> {
    Regex::new(&format!("(?{flags}){}", parts.join("|"))).ok()
}

/// A definite refusal of the credential: a model-access refusal never outweighs it.
static INVALID_CREDENTIAL: LazyLock<Option<Regex>> = LazyLock::new(|| {
    let credential = format!(r"(?:{KEY}|{TOKEN_KIND}?[ _-]?token(?!s)|{CREDENTIALS})");
    let named = format!(r"(?:{KEY}|{TOKEN_KIND}[ _-]?token(?!s)|{CREDENTIALS})");
    compile(
        &[
            status("401"),
            "invalid_grant".to_owned(),
            "authentication_error".to_owned(),
            "oauth refresh failed".to_owned(),
            format!("{BAD}[ _-]*{credential}"),
            format!("missing[ _-]*{named}"),
            format!(
                r"(?<![A-Za-z0-9_]){credential}(?: you provided)?[ _-]+(?:(?:is|are|was|were|has|have)[ _-]+)?(?:been[ _-]+)?{BAD}"
            ),
            format!(r"(?<![A-Za-z0-9_]){named}[ _-]+(?:(?:is|are|was|were)[ _-]+)?missing"),
            format!("security token included in the request is {BAD}"),
            r"\bSSO session\b[^.\n]*?\b(?:expired|invalid)\b".to_owned(),
            r"\baws sso login\b".to_owned(),
            r"\bbad credentials\b".to_owned(),
            r"\binsufficient authentication scopes\b".to_owned(),
            r"\bcheck your AWS secret access key\b".to_owned(),
            r"\binvalid[ _]authentication\b".to_owned(),
            r"\bauthentication fail(?:s|ed)\b".to_owned(),
            r"\breconnect ChatGPT\b".to_owned(),
            r"\bnot logged in\b".to_owned(),
            r"\brefresh[ _-]?token[ _-](?:(?:was|has|is)[ _-])?(?:already[ _-])?(?:been[ _-])?(?:re)?used\b"
                .to_owned(),
            format!(r"\b(?:did not|didn.t) provide an? {KEY}"),
            format!(r"\b{KEY}(?: header)? is required\b"),
        ],
        "i",
    )
});

/// A refused or absent credential in other words.
static CREDENTIAL_REFUSED: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile(
        &[
            "unauthori[sz]ed".to_owned(),
            "re-?authenticate".to_owned(),
            r"\bsession (?:has |is )?expired\b".to_owned(),
            r"\bno[ _-]+(?:auth[ _-]+)?(?:api[ _-]?key|credentials?)\b".to_owned(),
            r"\b(?:could ?not|couldn't|unable to|failed to) (?:load|find|resolve|locate) (?:the )?(?:default )?credentials\b"
                .to_owned(),
            r"\b(?:sign(?:ing)?|log(?:ging)?)[ -]?in(?: with [\w-]+)? again\b".to_owned(),
        ],
        "i",
    )
});

static FORBIDDEN: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile(
        &[
            status("403"),
            "forbidden".to_owned(),
            "permission[ _]denied".to_owned(),
        ],
        "i",
    )
});

static NAMES_CREDENTIAL: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile(
        &[r"api[ _-]?key|\bkey\b|token(?!s)|authenticat|credential".to_owned()],
        "i",
    )
});

static MODEL_ACCESS: LazyLock<Option<Regex>> = LazyLock::new(|| {
    compile(
        &[
            r"\bmodel_not_found\b|\binvalid model id(?:entifier)?\b|\bmodel id(?:entifier)? (?:provided )?is invalid\b".to_owned(),
            r"\bmodel(?:\s+[^\s,;]+)? (?:was |is )?(?:not found|does not exist)\b".to_owned(),
            r"\bon.demand throughput (?:isn.t|is not) supported\b".to_owned(),
            r"\b[a-z0-9][a-z0-9_-]*(?:\.[a-z0-9][a-z0-9_:.-]*)+ is not available for (?:this|your) account\b".to_owned(),
            r"\b(?:model|inference profile)(?:\s+[^\s,;]+)? (?:is )?(?:not (?:available|enabled|supported)|unavailable) (?:for|to|in) (?:this|your|the) (?:account|region|endpoint)\b".to_owned(),
            r"\baccount (?:is not|isn.t) (?:authorized|approved|eligible) (?:for|to (?:access|use)) (?:this |the )?model\b".to_owned(),
            r"\b(?:(?:no access|(?:do not|don.t) have access) to|not authorized to access) (?:(?:this|the|that|requested|specified) )?model\b|\baccess to (?:this|the|that) model (?:is |has been )?denied\b".to_owned(),
        ],
        "i",
    )
});

fn matches(pattern: &LazyLock<Option<Regex>>, text: &str) -> bool {
    pattern
        .as_ref()
        .is_some_and(|re| re.is_match(text).unwrap_or(false))
}

/// Whether `text` reads as a refused credential: a refusal tied to one model is not.
#[must_use]
pub fn is_credential_error(text: &str) -> bool {
    if matches(&INVALID_CREDENTIAL, text) {
        return true;
    }
    if matches(&MODEL_ACCESS, text) {
        return false;
    }
    matches(&CREDENTIAL_REFUSED, text)
        || (matches(&FORBIDDEN, text) && matches(&NAMES_CREDENTIAL, text))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::is_credential_error;
    use serde_json::Value;

    #[test]
    fn a_text_reads_as_a_refused_credential_as_the_typescript_reads_it() {
        let rows: Value = serde_json::from_str(include_str!(
            "../../../packages/coding-agent/test/fixtures/application-parity/credential-errors.json"
        ))
        .unwrap();
        let rows = rows.as_array().unwrap();
        assert!(rows.len() > 30);
        for row in rows {
            let text = row["text"].as_str().unwrap();
            assert_eq!(
                is_credential_error(text),
                row["credential"].as_bool().unwrap(),
                "{text:?}"
            );
        }
    }
}
