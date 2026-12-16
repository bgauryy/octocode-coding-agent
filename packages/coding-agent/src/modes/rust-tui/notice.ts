import { createHash } from "node:crypto";
import { clipText } from "@octocodeai/octocode-common/clip";
import { getWarningRegistry } from "../../core/application/warnings.ts";

export type NoticeLevel = "info" | "warning" | "error";

/** A warning or error notice also lands in the warnings list, so the startup summary and `/warnings` show it. */
export function recordNotice(message: string, level: NoticeLevel): void {
	if (level !== "warning" && level !== "error") return;
	const [title = "", ...detail] = message.split("\n").filter((line) => line.trim());
	getWarningRegistry().report({
		id: `notice:${level}:${createHash("sha1").update(message).digest("hex").slice(0, 12)}`,
		source: "notice",
		severity: level,
		title: clipText(title, 300),
		detail,
	});
}
