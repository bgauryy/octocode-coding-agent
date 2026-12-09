import { decodeKittyPrintable } from "@octocodeai/octocode-tui";

/** The one line above `/providers` when it opens by itself. */
const NO_MODEL_INTRO = "no usable model yet — add a provider to start";

/** A `/` key, plain or as the keyboard protocol sends it. */
const isSlash = (data: string): boolean => (decodeKittyPrintable(data) ?? data) === "/";

/** The page options of the start with no model: the intro line, and `/` closing the page into `onClosed`. */
export function noModelPageOptions(onClosed: (data: string) => void) {
	return {
		intro: NO_MODEL_INTRO,
		introClosesOn: { test: isSlash, onClosed, note: "Type / to close this page and run a command." },
	};
}
