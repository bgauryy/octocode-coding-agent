import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeSharedAgentDb, recallVectors } from "../../../../db/src/api.ts";
import { sharedAgentDb } from "../../../src/storage/database.ts";
import { useEmbedder, resetEmbedderFailure } from "../../../src/octocode/history/vectors/embedder.ts";
import { vectorHits } from "../../../src/octocode/history/vectors/search.ts";
import { lastFailure } from "../../../src/octocode/history/vectors/status.ts";
import { fakeEmbedder } from "./fake-embedder.ts";

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-query-"));
	vi.stubEnv("OCTOCODE_AGENT_DB", path.join(dir, "db.sqlite"));
	useEmbedder(fakeEmbedder());
});
afterEach(() => {
	vi.useRealTimers();
	closeSharedAgentDb();
	useEmbedder(undefined);
	resetEmbedderFailure();
	vi.unstubAllEnvs();
	fs.rmSync(dir, { recursive: true, force: true });
});

function seed() {
	const db = sharedAgentDb().mirror.db;
	const row = {
		workspace: "w",
		model: "test",
		hash: "h",
		vector: new Float32Array([1]),
		store: "summary",
		session: "s1",
		key: "summary:1",
	};
	const payload = JSON.stringify({
		key: row.key,
		store: row.store,
		title: "saved",
		lines: ["summary"],
		text: "summary",
	});
	recallVectors.put(db, [{ ...row, payload }]);
	return { row, db };
}

it("rejects an already cancelled request before model work, even on an empty workspace", async () => {
	const model = fakeEmbedder();
	useEmbedder(model);
	await expect(vectorHits("w", "query", { signal: AbortSignal.abort(new Error("stopped")) })).rejects.toThrow(
		"stopped",
	);
	expect(model.calls).toHaveLength(0);
});

it("releases the worker request when the query deadline expires without disabling the model", async () => {
	seed();
	vi.useFakeTimers();
	let worker: AbortSignal | undefined;
	useEmbedder({
		model: "test",
		embed: (_texts, _kind, signal) => {
			worker = signal;
			return new Promise(() => {});
		},
	});
	const pending = vectorHits("w", "query");
	await vi.advanceTimersByTimeAsync(2501);
	expect(await pending).toEqual([]);
	expect(worker?.aborted).toBe(true);
	expect(lastFailure()).toBeUndefined();
});

it("skips corrupt or mismatched payloads without losing the other hits or disabling the embedder", async () => {
	const { row, db } = seed();
	recallVectors.put(db, [
		{ ...row, key: "bad", payload: "{" },
		{
			...row,
			key: "mismatch",
			payload: JSON.stringify({ key: "wrong", store: "memory", lines: [], title: "bad", text: "bad" }),
		},
	]);
	useEmbedder({ model: "test", embed: async () => [new Float32Array([1])] });
	const hits = await vectorHits("w", "query");
	expect(hits.map((hit) => hit.key)).toEqual(["summary:1"]);
	expect(lastFailure()).toBeUndefined();
});

it("filters out records before taking the nearest 50 hits for session-only searches", async () => {
	const { row, db } = seed();
	recallVectors.put(
		db,
		Array.from({ length: 51 }, (_, i) => {
			const key = `memory:M${i + 1}`;
			return {
				...row,
				key,
				store: "memory",
				session: undefined,
				payload: JSON.stringify({ key, store: "memory", title: "memo", text: "memo", lines: [] }),
			};
		}),
	);
	useEmbedder({ model: "test", embed: async () => [new Float32Array([1])] });
	const hits = await vectorHits("w", "query", { records: false });
	expect(hits.map((hit) => hit.key)).toEqual(["summary:1"]);
});

it("skips model work when only record stores have vectors for a session search", async () => {
	const { db } = seed();
	recallVectors.eraseSessions(db, ["s1"]);
	recallVectors.put(db, [
		{
			workspace: "w",
			model: "test",
			hash: "h",
			store: "memory",
			key: "memory:M1",
			vector: new Float32Array([1]),
			payload: "{}",
		},
	]);
	const model = fakeEmbedder("test");
	useEmbedder(model);
	expect(await vectorHits("w", "query", { records: false })).toEqual([]);
	expect(model.calls).toHaveLength(0);
});
