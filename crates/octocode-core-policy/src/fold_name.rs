//! A name as a case-insensitive file system compares it, so a protected name matches every spelling that opens the same
//! file (`packages/coding-agent/src/octocode/permission/fold-name.ts`): NFKC, full case folding by lower-, upper- and
//! lower-casing, without default-ignorable characters. It folds more than any one file system: an extra match only
//! refuses.

use icu_normalizer::ComposingNormalizerBorrowed;

/// `\p{Default_Ignorable_Code_Point}`.
fn ignorable(c: char) -> bool {
    matches!(
        c as u32,
        0x00ad
            | 0x034f
            | 0x061c
            | 0x115f..=0x1160
            | 0x17b4..=0x17b5
            | 0x180b..=0x180f
            | 0x200b..=0x200f
            | 0x202a..=0x202e
            | 0x2060..=0x206f
            | 0x3164
            | 0xfe00..=0xfe0f
            | 0xfeff
            | 0xffa0
            | 0xfff0..=0xfff8
            | 0x1bca0..=0x1bca3
            | 0x1d173..=0x1d17a
            | 0xe0000..=0xe0fff
    )
}

fn nfkc(text: &str) -> String {
    ComposingNormalizerBorrowed::new_nfkc()
        .normalize(text)
        .into_owned()
}

/// `name` folded for comparison.
pub(crate) fn fold_name(name: &str) -> String {
    let folded = nfkc(name).to_lowercase().to_uppercase().to_lowercase();
    nfkc(&folded).chars().filter(|c| !ignorable(*c)).collect()
}

#[cfg(test)]
mod tests {
    use super::fold_name;

    #[test]
    fn spellings_that_open_the_same_file_fold_together() {
        assert_eq!(fold_name("Sessions"), "sessions");
        assert_eq!(fold_name("MEMORY.md"), "memory.md");
        assert_eq!(fold_name("se\u{17f}sions"), "sessions");
        assert_eq!(fold_name("ses\u{200b}sions"), "sessions");
        assert_eq!(fold_name("\u{ff53}essions"), "sessions");
    }
}
