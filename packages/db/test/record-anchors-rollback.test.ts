import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { forRecord, upsert } from "../src/queries/record-anchors.ts";

describe("record anchors across a rolled-back transaction", () => {
	it("creates the table again after the transaction that first created it rolls back", () => {
		const db = new DatabaseSync(":memory:");
		db.exec("BEGIN");
		upsert(db, "w", "backlog", "B1", ["app.ts:3"], 1);
		expect(forRecord(db, "w", "backlog", "B1")).toEqual(["app.ts:3"]);
		db.exec("ROLLBACK");

		// The table went with the rollback: a later record still lands, and reads see it.
		expect(forRecord(db, "w", "backlog", "B1")).toEqual([]);
		upsert(db, "w", "backlog", "B1", ["app.ts:9"], 2);
		expect(forRecord(db, "w", "backlog", "B1")).toEqual(["app.ts:9"]);
		db.close();
	});
});
