import { stateMark } from "../../../theme/status.ts";
import type { DialogTheme } from "./theme.ts";

/** A question tab's mark: `✓` once answered, `◇` while it waits on the user. It holds still. */
export const tabMark = (theme: DialogTheme, answered: boolean): string =>
	stateMark(theme, answered ? "done" : "waiting");
