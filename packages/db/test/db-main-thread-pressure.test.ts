import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AgentDb, openDatabase } from "../src/api.ts";
import { busyTimeout, isBusy } from "../src/sqlite.ts";
import { tmp } from "./helpers.ts";

let owner: AgentDb;
let contender: AgentDb;
beforeEach(() => {
	const root = tmp();
	const locations = {
		file: path.join(root, "pressure.db"),
		mirrorFile: path.join(root, "mirror.db"),
		archiveDir: path.join(root, "archive"),
		privateParent: false,
	};
	owner = openDatabase(locations);
	contender = openDatabase(locations);
});
afterEach(() => {
	contender.close();
	owner.close();
	vi.restoreAllMocks();
});

describe("main-thread database pressure", () => {
	it("does not sleep or enter the callback when a peer owns the transaction", () => {
		const sleep = vi.spyOn(Atomics, "wait");
		const work = vi.fn();
		owner.transaction(() => {
			expect(() => contender.transaction(work)).toThrow(expect.objectContaining({ errcode: 5 }));
		});
		expect(work).not.toHaveBeenCalled();
		expect(sleep).not.toHaveBeenCalled();
		expect(contender.db.isTransaction).toBe(false);
	});

	it("opens main-thread statements without a busy handler wait", () => {
		expect(busyTimeout(contender.db)).toBe(0);
		owner.transaction(() => {
			try {
				contender.transaction(() => {});
			} catch (error) {
				expect(isBusy(error)).toBe(true);
			}
		});
	});
});
