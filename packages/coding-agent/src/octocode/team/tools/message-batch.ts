import { errorMessage, isRecord } from "@octocodeai/octocode-contracts/guards";
import type { ToolDefinition } from "../../../core/features/index.ts";
import { BatchAbortedError, type BatchOutcome } from "../../shared/batch.ts";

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
	signal?: AbortSignal,
): Promise<Result> {
	const outcomes: BatchOutcome[] = [];
	const batch: unknown[] = [];
	let failed = 0;
	for (const [index, entry] of entries.entries()) {
		if (signal?.aborted) {
			if (outcomes.length) throw new BatchAbortedError("sendMessage", entries.length, outcomes);
			signal.throwIfAborted();
		}
		try {
			const result = await single({ ...defaults, ...entry });
			const text = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ");
			outcomes.push({ index, status: "applied", text });
			batch.push(isRecord(result.details) ? result.details : {});
		} catch (error) {
			if (signal?.aborted || (error instanceof Error && error.name === "AbortError")) {
				outcomes.push({ index, status: "unknown", text: "Delivery interrupted. Check before resending." });
				throw new BatchAbortedError("sendMessage", entries.length, outcomes);
			}
			failed++;
			outcomes.push({ index, status: "refused", text: `error: ${errorMessage(error)}` });
			batch.push({ error: errorMessage(error) });
		}
	}
	const text = outcomes.map((row) => (entries.length > 1 ? `${row.index + 1}. ${row.text}` : row.text)).join("\n");
	if (failed === entries.length) throw new Error(text);
	return { content: [{ type: "text", text }], details: { batch } };
}
