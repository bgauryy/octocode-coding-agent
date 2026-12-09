/**
 * A person is at a terminal UI this session serves: the terminal UI (`tui`) or the Rust client in another process
 * (`terminal-client`). Features that draw through `ctx.ui` (widgets, panels, editor hooks) apply to both; code that
 * draws Node components in this process or writes to its terminal checks `ctx.mode === "tui"` itself.
 */
export const hasTerminalUi = (ctx: { readonly hasUI: boolean; readonly mode: string }): boolean =>
	ctx.hasUI && (ctx.mode === "tui" || ctx.mode === "terminal-client");
