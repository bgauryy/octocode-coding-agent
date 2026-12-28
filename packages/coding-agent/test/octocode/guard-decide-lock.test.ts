import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { approveAll, decideOne, refreshed } from "../../src/octocode/guard/actions.ts";
import { mcpItem } from "../../src/octocode/guard/items.ts";
import { resolveReviews } from "../../src/octocode/guard/store.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import { tmp } from "./helpers.ts";

it("saves a security decision once another connection stops writing, instead of failing", async () => {
	const root = fs.realpathSync(tmp("octocode-guard-lock-"));
	const db = openAgentDb(path.join(root, "agent.db"));
	onTestFinished(() => db.close());
	const options = { db };
	const reviews = resolveReviews(
		[
			mcpItem({
				name: "weather",
				source: path.join(root, "mcp.json"),
				scope: "global",
				config: { command: "npx", args: ["-y", "weather-mcp@1.0.0"] },
			}),
		],
		options,
	);
	const writer = new DatabaseSync(db.file);
	onTestFinished(() => writer.close());
	const whileLocked = async <T>(work: () => Promise<T>): Promise<T> => {
		writer.exec("BEGIN IMMEDIATE");
		const running = work();
		// The decision has met the lock by now: its first try runs before it returns the promise.
		writer.exec("COMMIT");
		return running;
	};
	const word = () => refreshed(reviews, options)[0]?.word;

	await whileLocked(() => approveAll(reviews, ["mcp"], "test", options));
	expect(word()).toBe("approved");
	await whileLocked(() => decideOne(refreshed(reviews, options)[0], "deny", "test", options));
	expect(word()).toBe("denied");
	await whileLocked(() => decideOne(refreshed(reviews, options)[0], "forget", "test", options));
	expect(word()).toBe("not checked");
});
