//! Where the host keeps its files: `getAgentDir` (`packages/coding-agent/src/config.ts`) for a start the launcher
//! routes: `OCTOCODE_CODING_AGENT_DIR`, else `OCTOCODE_HOME`, else `~/.octocode/octocodecode`. A leading `~/` expands.

use std::path::PathBuf;

/// The agent directory, or `None` when neither a variable nor `HOME` names one. A value is trimmed, `~` and `~/` expand,
/// and a relative path is taken from the current directory (as `normalizePath` and `resolve` do in the host).
pub fn agent_dir(env: &impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    let home = env("HOME").map(PathBuf::from);
    let expand = |value: String| {
        let value = value.trim();
        let path = match (value, &home) {
            ("~", Some(home)) => home.clone(),
            (value, Some(home)) if value.starts_with("~/") => home.join(&value[2..]),
            _ => PathBuf::from(value),
        };
        if path.is_relative() {
            std::env::current_dir().map_or(path.clone(), |cwd| cwd.join(&path))
        } else {
            path
        }
    };
    let set = |name: &str| env(name).filter(|value| !value.trim().is_empty());
    set("OCTOCODE_CODING_AGENT_DIR")
        .map(expand)
        .or_else(|| set("OCTOCODE_HOME").map(expand))
        .or_else(|| home.map(|home| home.join(".octocode").join("octocodecode")))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn the_agent_dir_follows_the_host_s_precedence() {
        let vars = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| (*value).to_string())
            }
        };
        let both = vars(&[
            ("HOME", "/h"),
            ("OCTOCODE_HOME", "/home-var"),
            ("OCTOCODE_CODING_AGENT_DIR", "~/agent"),
        ]);
        assert_eq!(agent_dir(&both), Some(PathBuf::from("/h/agent")));
        let home_var = vars(&[("HOME", "/h"), ("OCTOCODE_HOME", "/home-var")]);
        assert_eq!(agent_dir(&home_var), Some(PathBuf::from("/home-var")));
        let plain = vars(&[("HOME", "/h")]);
        assert_eq!(
            agent_dir(&plain),
            Some(PathBuf::from("/h/.octocode/octocodecode"))
        );
        assert_eq!(agent_dir(&vars(&[])), None);
    }

    #[test]
    fn blank_bare_tilde_and_relative_values_match_the_host() {
        let vars = |pairs: Vec<(&'static str, &'static str)>| {
            move |name: &str| {
                pairs
                    .iter()
                    .find(|(key, _)| *key == name)
                    .map(|(_, value)| (*value).to_string())
            }
        };
        let blank = vars(vec![("HOME", "/h"), ("OCTOCODE_CODING_AGENT_DIR", "  ")]);
        assert_eq!(
            agent_dir(&blank),
            Some(PathBuf::from("/h/.octocode/octocodecode"))
        );
        let tilde = vars(vec![("HOME", "/h"), ("OCTOCODE_CODING_AGENT_DIR", "~")]);
        assert_eq!(agent_dir(&tilde), Some(PathBuf::from("/h")));
        let relative = vars(vec![
            ("HOME", "/h"),
            ("OCTOCODE_CODING_AGENT_DIR", " rel/dir "),
        ]);
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(agent_dir(&relative), Some(cwd.join("rel/dir")));
    }
}
