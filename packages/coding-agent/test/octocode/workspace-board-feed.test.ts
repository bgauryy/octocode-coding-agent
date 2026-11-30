import { describe, expect, it, vi } from "vitest";
import { STATES, type Snapshot } from "@octocodeai/octocode-contracts/snapshot";
import { BoardFeed, type BoardReader, type BoardSource } from "../../src/octocode/workspace/board-feed.ts";

const emptyBoard = (now: number): Snapshot => ({
	repo: "r",
	generatedAt: now,
	states: STATES,
	idleMs: 1000,
	items: [],
});

describe("board feed checks", () => {
	it("asks for the revision only after the file stamp moved, and builds only after the revision moved", () => {
		let stamp = "s1";
		let revision = "1";
		const source = {
			fileStamp: vi.fn(() => stamp),
			revision: vi.fn(() => revision),
			load: vi.fn(emptyBoard),
			lives: () => false,
		} satisfies BoardSource;
		const feed = new BoardFeed();
		const reader: BoardReader = { workspace: "w", send: vi.fn(), end: vi.fn() };
		feed.join(reader, () => source);
		expect(source.load).toHaveBeenCalledTimes(1);
		expect(reader.send).toHaveBeenCalledTimes(1);
		feed.tick();
		feed.tick();
		expect(source.revision).toHaveBeenCalledTimes(1);
		stamp = "s2";
		feed.tick();
		expect(source.revision).toHaveBeenCalledTimes(2);
		expect(source.load).toHaveBeenCalledTimes(1);
		revision = "2";
		stamp = "s3";
		feed.tick();
		expect(source.load).toHaveBeenCalledTimes(2);
		expect(reader.send).toHaveBeenCalledTimes(2);
		feed.leave(reader);
		stamp = "s4";
		feed.tick();
		expect(source.fileStamp).toHaveBeenCalledTimes(5);
	});

	it("ends a workspace's readers when its board cannot be built, and keeps other workspaces", () => {
		let revision = "1";
		const broken = { fileStamp: () => revision, revision: () => revision, load: vi.fn(emptyBoard), lives: () => false };
		const healthy = { fileStamp: () => "x", revision: () => "1", load: vi.fn(emptyBoard), lives: () => false };
		const feed = new BoardFeed();
		const bad: BoardReader = { workspace: "bad", send: vi.fn(), end: vi.fn() };
		const good: BoardReader = { workspace: "good", send: vi.fn(), end: vi.fn() };
		feed.join(bad, () => broken);
		feed.join(good, () => healthy);
		broken.load.mockImplementation(() => {
			throw new Error("secret in board");
		});
		revision = "2";
		feed.tick();
		expect(bad.end).toHaveBeenCalledTimes(1);
		expect(good.end).not.toHaveBeenCalled();
	});
});
