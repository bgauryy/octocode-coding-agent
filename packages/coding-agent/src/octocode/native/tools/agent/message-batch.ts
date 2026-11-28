import { errorMessage, isRecord } from "@octocodeai/octocode-contracts/guards";
import type { ToolDefinition } from "../../../../core/features/index.ts";

type Result = Awaited<ReturnType<ToolDefinition["execute"]>>;
type Fields = Record<string, unknown>;

/**
 * Send each entry in order through `single`, the one-message path (field checks, delivery), with `defaults` beneath each entry. A failed entry is reported on its line and the rest still go: messages to
 * different recipients do not depend on each other. Every entry failing fails the call.
 */
export async function runMessageBatch(
	entries: readonly Fields[],
	defaults: Fields,
	single: (fields: Fields) => Promise<Result>,
): Promise<Result> {
	const lines: string[] = [];
	const batch: unknown[] = [];
	let failed = 0;
	for (const [index, entry] of entries.entries()) {
		const prefix = entries.length > 1 ? `${index + 1}. ` : "";
		try {
			const result = await single({ ...defaults, ...entry });
			const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");
			lines.push(`${prefix}${text}`);
			batch.push(isRecord(result.details) ? result.details : {});
		} catch (error) {
			failed++;
			lines.push(`${prefix}error: ${errorMessage(error)}`);
			batch.push({ error: errorMessage(error) });
		}
	}
	if (failed === entries.length) throw new Error(lines.join("\n"));
	return { content: [{ type: "text", text: lines.join("\n") }], details: { batch } };
}
