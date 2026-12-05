//! MCP calls (the `mcp-call` gate family): the class a call asks as, and what a browser MCP call does beyond driving
//! pages in the isolated browser. The server's own `destructiveHint` only adds an ask (`mcp.destructive`); a read
//! (`mcp.read`) needs a trusted server entry's `roles`; anything else is `mcp.write`. A call's arguments belong to the
//! server and decide nothing here, except a browser call's, whose parts the host lists: attaching to a browser the user
//! runs, another program as the browser (`launch.chromePath`), page scripts, raw CDP (which can reach cookies), CDP that
//! lets Chrome save downloads or wraps another command, and files from outside the workspace sent to a page. The host
//! words each finding for the dialog.

use crate::paths::{canonical_path, is_within, join};
use octocode_core_contracts::gate::{
    BrowserFinding, BrowserFindingForm, BrowserFindingKind, BrowserParts, GateAnswer, GateCode,
    GateDecisionClass, McpCallFacts,
};
use serde_json::Value;
use std::path::Path;

/// CDP methods that let Chrome save downloads, to the folder the caller names or to the default one.
const DOWNLOAD_CDP: [&str; 2] = ["Browser.setDownloadBehavior", "Page.setDownloadBehavior"];
/// A CDP method that carries another command as a string, so it may be any of the above.
const WRAPPING_CDP: [&str; 1] = ["Target.sendMessageToTarget"];

/// Upload paths in an `act` value or `files` parameter: one path, `a|b` (the package's separator) or a list.
fn upload_paths(value: Option<&Value>) -> Vec<String> {
    let raw: Vec<&str> = match value {
        Some(Value::Array(items)) => items.iter().filter_map(Value::as_str).collect(),
        Some(Value::String(text)) => text.split('|').collect(),
        _ => Vec::new(),
    };
    raw.into_iter()
        .map(str::trim)
        .filter(|each| !each.is_empty())
        .map(str::to_owned)
        .collect()
}

const fn finding(
    kind: BrowserFindingKind,
    form: BrowserFindingForm,
    subject: String,
    detail: Option<String>,
) -> BrowserFinding {
    BrowserFinding {
        kind,
        form,
        subject,
        detail,
    }
}

/// What a browser MCP call does beyond driving pages, in the order it is found (raw CDP, page scripts, attaching, another
/// program, download and wrapping CDP, uploads); uploads from inside the workspace are ordinary calls, and a session
/// with no workspace has every path outside.
fn browser_findings(parts: &BrowserParts, facts: &McpCallFacts) -> Vec<BrowserFinding> {
    use BrowserFindingForm as Form;
    use BrowserFindingKind as Kind;
    let mut found = Vec::new();
    let mut uploads: Vec<String> = Vec::new();
    // Raw protocol is opaque: a method allowlist cannot prove no cookie access.
    if parts.tool == "cdp" || !parts.cdp.is_empty() {
        let methods: Vec<&str> = parts.cdp.iter().map(|each| each.method.as_str()).collect();
        found.push(finding(Kind::Cookies, Form::Cdp, methods.join(", "), None));
    }
    for source in &parts.scripts {
        found.push(finding(Kind::Control, Form::Script, source.clone(), None));
    }
    if parts.attach {
        found.push(finding(Kind::Control, Form::Attach, String::new(), None));
    }
    if let Some(program) = &parts.chrome_path {
        found.push(finding(
            Kind::Control,
            Form::ChromePath,
            program.clone(),
            None,
        ));
    }
    for cdp in &parts.cdp {
        let behavior = cdp.params.get("behavior").and_then(Value::as_str);
        if DOWNLOAD_CDP.contains(&cdp.method.as_str())
            && behavior != Some("deny")
            && behavior != Some("default")
        {
            let folder = cdp
                .params
                .get("downloadPath")
                .and_then(Value::as_str)
                .map(str::to_owned);
            found.push(finding(
                Kind::Control,
                Form::CdpDownload,
                cdp.method.clone(),
                folder,
            ));
        } else if WRAPPING_CDP.contains(&cdp.method.as_str()) {
            found.push(finding(
                Kind::Control,
                Form::CdpWrap,
                cdp.method.clone(),
                None,
            ));
        } else if cdp.method == "DOM.setFileInputFiles" {
            uploads.extend(upload_paths(cdp.params.get("files")));
        }
    }
    for act in &parts.acts {
        if act.get("action").and_then(Value::as_str) == Some("upload") {
            uploads.extend(upload_paths(act.get("value")));
        }
    }
    let root = facts
        .workspace
        .as_deref()
        .map(|dir| canonical_path(Path::new(dir)));
    let cwd = Path::new(&facts.cwd);
    let mut outside: Vec<String> = Vec::new();
    for file in uploads {
        let resolved = canonical_path(&join(cwd, &file));
        if root
            .as_deref()
            .is_some_and(|root| is_within(&resolved, root))
        {
            continue;
        }
        let text = resolved.to_string_lossy().into_owned();
        if !outside.contains(&text) {
            outside.push(text);
        }
    }
    found.extend(
        outside
            .into_iter()
            .map(|file| finding(Kind::Upload, Form::Upload, file, None)),
    );
    found
}

/// The `mcp-call` answer: `params.action` is the call's class; a browser call that does more than drive pages asks,
/// listing its findings; any other call is allowed here and its class decides in the mode.
pub(crate) fn mcp_call(_tool: &str, _input: &Value, facts: &McpCallFacts) -> GateAnswer {
    let action = if facts.destructive_hint {
        "mcp.destructive"
    } else if facts.declared_read {
        "mcp.read"
    } else {
        "mcp.write"
    };
    let findings = facts
        .browser
        .as_ref()
        .map(|parts| browser_findings(parts, facts))
        .unwrap_or_default();
    if findings.is_empty() {
        return GateAnswer::new(
            GateDecisionClass::Allow,
            GateCode::McpCall,
            &[("action", action)],
            None,
        );
    }
    GateAnswer::new(
        GateDecisionClass::Ask,
        GateCode::McpCall,
        &[("action", action)],
        None,
    )
    .with_findings(findings)
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::Value;
    use std::path::Path;

    #[derive(Deserialize)]
    struct Old {
        action: String,
        control: Vec<String>,
        cookies: Vec<String>,
        outside: Vec<String>,
    }

    #[derive(Deserialize)]
    struct Recorded {
        question: Value,
        recorded: Old,
    }

    /// What the answer says, in the recording's terms: the class, how many `control` and `cookies` findings, and the
    /// upload paths. The host's wording of each finding is checked against the recorded lines by the TypeScript test.
    fn summary(answer: &Value) -> (String, usize, usize, Vec<String>) {
        let findings = answer["findings"].as_array().cloned().unwrap_or_default();
        let count = |kind: &str| findings.iter().filter(|each| each["kind"] == kind).count();
        let uploads = findings
            .iter()
            .filter(|each| each["kind"] == "upload")
            .filter_map(|each| each["subject"].as_str().map(str::to_owned))
            .collect();
        let action = answer["params"]["action"].as_str().unwrap_or("").to_owned();
        (action, count("control"), count("cookies"), uploads)
    }

    /// The classification the TypeScript rule gave before it moved (`fixtures/mcp-calls.json`), replayed: every call
    /// must come out the same.
    #[test]
    fn the_rule_answers_as_the_typescript_rule_recorded() -> Result<(), Box<dyn std::error::Error>>
    {
        let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/mcp-calls.json");
        let cases: Vec<Recorded> = serde_json::from_str(&std::fs::read_to_string(path)?)?;
        let dir = tempfile::tempdir()?;
        let root = std::fs::canonicalize(dir.path())?;
        std::fs::create_dir_all(root.join("work/.git"))?;
        std::fs::create_dir_all(root.join("work/sub"))?;
        std::fs::create_dir_all(root.join("nows/sub"))?;
        std::fs::write(root.join("work/sub/in.txt"), "x")?;
        std::fs::write(root.join("out.txt"), "x")?;
        #[cfg(unix)]
        std::os::unix::fs::symlink(root.join("out.txt"), root.join("work/link.txt"))?;
        let root_text = root.to_string_lossy().into_owned();
        let mut differ = Vec::new();
        for case in &cases {
            let question: Value =
                serde_json::from_str(&case.question.to_string().replace("{ROOT}", &root_text))?;
            let old = &case.recorded;
            let expected = (
                old.action.clone(),
                old.control.len(),
                old.cookies.len(),
                old.outside
                    .iter()
                    .map(|file| file.replace("{ROOT}", &root_text))
                    .collect::<Vec<_>>(),
            );
            let answer = serde_json::from_str::<Value>(&crate::gate_question::decide(
                &question.to_string(),
            )?)?;
            let got = summary(&answer);
            let asks = expected.1 + expected.2 + expected.3.len() > 0;
            if got != expected || (answer["decision"] == "ask") != asks {
                differ.push(format!(
                    "{}: got {answer}, recorded {expected:?}",
                    question["input"]
                ));
            }
        }
        assert!(cases.len() > 20, "too few recorded cases");
        assert!(
            differ.is_empty(),
            "{} differ:\n{}",
            differ.len(),
            differ.join("\n")
        );
        Ok(())
    }
}
