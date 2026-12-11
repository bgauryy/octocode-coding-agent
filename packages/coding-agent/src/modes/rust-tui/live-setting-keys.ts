/** Settings keys the terminal applies immediately (shared by Rust TUI settings catalog and legacy host appliers). */
export const LIVE_SETTING_KEYS: ReadonlySet<string> = new Set([
	"theme",
	"hideThinkingBlock",
	"editorPaddingX",
	"outputPad",
	"autocompleteMaxVisible",
	"showHardwareCursor",
	"terminal.clearOnShrink",
	"terminal.reduceMotion",
	"terminal.latencyFence",
	"terminal.emojiMarks",
	"terminal.screenReader",
	"tuiMode",
	"fullscreenScrollbar",
	"fullscreenCopyOnSelect",
]);

/** Whether the terminal applies `key` at once, so `/settings get` and `list` say it applies now. */
export const isLiveSetting = (key: string): boolean => LIVE_SETTING_KEYS.has(key);
