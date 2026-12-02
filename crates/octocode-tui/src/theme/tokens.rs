//! Every theme token of `packages/coding-agent/src/theme/theme-tokens.ts` (`THEME_TOKENS`), with its slot and its
//! fallback. The list is closed and shared: a token is only ever added.

/// Which colour a token paints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Slot {
    Foreground,
    Background,
}

macro_rules! tokens {
    ($( $variant:ident = $name:literal, $slot:ident $(, fallback $fallback:ident)? ; )*) => {
        /// A theme token. `Token::name()` is the JSON key in a theme file's `colors`.
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub enum Token {
            $( $variant, )*
        }

        impl Token {
            /// Every token, in `THEME_TOKENS` order.
            pub const ALL: &'static [Token] = &[ $( Token::$variant, )* ];

            /// The number of tokens.
            pub const COUNT: usize = Self::ALL.len();

            /// The token's key in a theme file.
            pub const fn name(self) -> &'static str {
                match self {
                    $( Token::$variant => $name, )*
                }
            }

            /// Foreground or background.
            pub const fn slot(self) -> Slot {
                match self {
                    $( Token::$variant => Slot::$slot, )*
                }
            }

            /// The token an optional token takes its value from when a theme omits it.
            pub const fn fallback(self) -> Option<Token> {
                match self {
                    $( Token::$variant => tokens!(@fallback $($fallback)?), )*
                }
            }

            /// Looks a token up by its theme-file key.
            pub fn from_name(name: &str) -> Option<Token> {
                match name {
                    $( $name => Some(Token::$variant), )*
                    _ => None,
                }
            }

            /// Position in `ALL`, for array-backed lookups.
            pub const fn index(self) -> usize {
                self as usize
            }
        }
    };
    (@fallback $fallback:ident) => { Some(Token::$fallback) };
    (@fallback) => { None };
}

tokens! {
    Accent = "accent", Foreground;
    Border = "border", Foreground;
    BorderAccent = "borderAccent", Foreground;
    BorderMuted = "borderMuted", Foreground;
    Success = "success", Foreground;
    Error = "error", Foreground;
    Warning = "warning", Foreground;
    Muted = "muted", Foreground;
    Dim = "dim", Foreground;
    Text = "text", Foreground;
    ThinkingText = "thinkingText", Foreground;
    ScrollbarTrack = "scrollbarTrack", Foreground, fallback Muted;
    ScrollbarThumb = "scrollbarThumb", Foreground, fallback Text;
    SelectedBg = "selectedBg", Background;
    SearchMatchBg = "searchMatchBg", Background, fallback SelectedBg;
    SearchMatchText = "searchMatchText", Foreground, fallback Text;
    UserMessageBg = "userMessageBg", Background;
    UserMessageText = "userMessageText", Foreground;
    CustomMessageBg = "customMessageBg", Background;
    CustomMessageText = "customMessageText", Foreground;
    CustomMessageLabel = "customMessageLabel", Foreground;
    ToolPendingBg = "toolPendingBg", Background;
    ToolSuccessBg = "toolSuccessBg", Background;
    ToolErrorBg = "toolErrorBg", Background;
    ToolTitle = "toolTitle", Foreground;
    ToolOutput = "toolOutput", Foreground;
    ToolReason = "toolReason", Foreground, fallback Muted;
    MdHeading = "mdHeading", Foreground;
    MdLink = "mdLink", Foreground;
    MdLinkUrl = "mdLinkUrl", Foreground;
    MdCode = "mdCode", Foreground;
    MdCodeBlock = "mdCodeBlock", Foreground;
    MdCodeBlockBorder = "mdCodeBlockBorder", Foreground;
    MdQuote = "mdQuote", Foreground;
    MdQuoteBorder = "mdQuoteBorder", Foreground;
    MdHr = "mdHr", Foreground;
    MdListBullet = "mdListBullet", Foreground;
    ToolDiffAdded = "toolDiffAdded", Foreground;
    ToolDiffRemoved = "toolDiffRemoved", Foreground;
    ToolDiffContext = "toolDiffContext", Foreground;
    SyntaxComment = "syntaxComment", Foreground;
    SyntaxKeyword = "syntaxKeyword", Foreground;
    SyntaxFunction = "syntaxFunction", Foreground;
    SyntaxVariable = "syntaxVariable", Foreground;
    SyntaxString = "syntaxString", Foreground;
    SyntaxNumber = "syntaxNumber", Foreground;
    SyntaxType = "syntaxType", Foreground;
    SyntaxOperator = "syntaxOperator", Foreground;
    SyntaxPunctuation = "syntaxPunctuation", Foreground;
    ThinkingOff = "thinkingOff", Foreground;
    ThinkingMinimal = "thinkingMinimal", Foreground;
    ThinkingLow = "thinkingLow", Foreground;
    ThinkingMedium = "thinkingMedium", Foreground;
    ThinkingHigh = "thinkingHigh", Foreground;
    ThinkingXhigh = "thinkingXhigh", Foreground;
    ThinkingMax = "thinkingMax", Foreground, fallback ThinkingXhigh;
    BashMode = "bashMode", Foreground;
    BrandStart = "brandStart", Foreground, fallback Accent;
    BrandMid = "brandMid", Foreground, fallback BorderAccent;
    BrandEnd = "brandEnd", Foreground, fallback MdLink;
    BrandGlow = "brandGlow", Foreground, fallback Accent;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_all_61_tokens_with_valid_fallbacks() {
        assert_eq!(Token::COUNT, 61);
        let background = Token::ALL
            .iter()
            .filter(|token| token.slot() == Slot::Background)
            .count();
        assert_eq!(background, 7);
        for (position, token) in Token::ALL.iter().enumerate() {
            assert_eq!(token.index(), position);
            assert_eq!(Token::from_name(token.name()), Some(*token));
            if let Some(fallback) = token.fallback() {
                assert_eq!(
                    fallback.slot(),
                    token.slot(),
                    "{token:?} falls back across slots"
                );
                assert!(
                    fallback.fallback().is_none(),
                    "{token:?} has a fallback chain"
                );
            }
        }
    }
}
