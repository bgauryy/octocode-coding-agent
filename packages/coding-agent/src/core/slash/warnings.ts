/** `/warnings` over the registry list: the text a terminal shows, or the usage when the argument is not `text`. */

import type { WarningEntry } from "@octocodeai/octocode-contracts";
import { formatWarnings } from "../application/warnings-format.ts";

export type WarningsReply = { kind: "text" | "usage"; text: string };

export function warningsReply(args: string, entries: readonly WarningEntry[]): WarningsReply {
	const word = args.trim();
	if (word !== "" && word !== "text") return { kind: "usage", text: "Usage: /warnings [text]" };
	const lines = formatWarnings(entries);
	return { kind: "text", text: lines.length === 0 ? "No warnings." : lines.join("\n") };
}
