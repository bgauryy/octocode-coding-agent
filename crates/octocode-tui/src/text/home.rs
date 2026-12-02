//! The home folder written `~` (`packages/common/src/home-tilde.ts`).

/// `file` with the home folder written `~` (`homeTilde`): the home folder itself is `~`, a path inside it is `~` and the
/// rest; a sibling that only shares the home folder's name is unchanged. A trailing slash on `home` is ignored.
pub fn home_tilde(file: &str, home: Option<&str>) -> String {
    let root = home.unwrap_or("").trim_end_matches('/');
    if root.is_empty() || !file.starts_with(root) {
        return file.to_string();
    }
    let rest = &file[root.len()..];
    if rest.is_empty() {
        "~".to_string()
    } else if rest.starts_with('/') {
        format!("~{rest}")
    } else {
        file.to_string()
    }
}
