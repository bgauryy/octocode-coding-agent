import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { QueueDrainFacts } from "../../src/model-planner.ts";

const root = new URL("../../../../crates/octocode-core-ai/fixtures/plans/", import.meta.url);
export const compactQueueFixturePath = fileURLToPath(new URL("queue-compact/queue-drain.ndjson", root));

/** The existing exhaustive flags cases supply fixed expected plans; only their representation changes. */
export function compactQueueFixtures(): string {
	return (
		readFileSync(new URL("queue/queue-drain.ndjson", root), "utf8")
			.trim()
			.split("\n")
			.map((line) => {
				const row = JSON.parse(line) as {
					case: string;
					input: { mode: "all" | "one-at-a-time"; together: boolean[] };
					plan: { count: number };
				};
				const { together, mode } = row.input;
				const boundary = together.indexOf(false);
				const input = {
					mode,
					length: together.length,
					leadingTogether: boundary < 0 ? together.length : boundary,
				} satisfies QueueDrainFacts;
				return JSON.stringify({ ...row, input });
			})
			.join("\n") + "\n"
	);
}
export function writeCompactQueueFixtures(): void {
	mkdirSync(fileURLToPath(new URL("queue-compact/", root)), { recursive: true });
	writeFileSync(compactQueueFixturePath, compactQueueFixtures());
}
