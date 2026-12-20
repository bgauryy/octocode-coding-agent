/** The public names the `./tui/` modules own, re-exported by `../tui.ts` and the package index. */

export {
	type Component,
	type Focusable,
	isFocusable,
	type TuiMouseButton,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	type TuiMouseEventType,
} from "./component.ts";
export { compositeTuiLine } from "./composite.ts";
export { Container } from "./container.ts";
export { CURSOR_MARKER, FAKE_CURSOR_START, renderFakeCursor } from "./cursor.ts";
export type {
	OverlayAnchor,
	OverlayBounds,
	OverlayHandle,
	OverlayMargin,
	OverlayOptions,
	OverlayUnfocusOptions,
	SizeValue,
} from "./overlay-types.ts";
export type { RenderErrorListener } from "./render-isolation.ts";
export {
	isRenderStable,
	linkRenderChild,
	recordUntrackedRenders,
	renderChanged,
	renderSerial,
	settleRender,
	trackRenderChanges,
} from "./render-signal.ts";
export {
	type TUI,
	type TuiInputListener,
	type TuiInputListenerResult,
	type TuiMode,
	type TuiStopOptions,
} from "./types.ts";
