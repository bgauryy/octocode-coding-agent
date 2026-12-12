import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, openDatabase, recallVectors } from "../src/api.ts";
import { tmp } from "./helpers.ts";

let agent: AgentDb;
beforeEach(() => {
	const dir = tmp();
	agent = openDatabase({
		file: path.join(dir, "agent.db"),
		mirrorFile: path.join(dir, "transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});
});
afterEach(() => agent.close());

const unit = (...values: number[]): Float32Array => {
	const norm = Math.hypot(...values);
	return Float32Array.from(values.map((value) => value / norm));
};
const row = (workspace: string, key: string, vector: Float32Array, extra: Partial<recallVectors.VectorRow> = {}) => ({
	workspace,
	store: "memory",
	key,
	model: "m1",
	hash: `h-${key}`,
	vector,
	payload: `{"key":"${key}"}`,
	...extra,
});
const put = (...rows: recallVectors.VectorRow[]) =>
	agent.mirror.transaction(() => recallVectors.put(agent.mirror.db, rows));

describe("recall vectors", () => {
	it("reads nothing before any vector is stored", () => {
		expect(recallVectors.count(agent.mirror.db, "w1", "m1")).toBe(0);
		expect(
			recallVectors.search(agent.mirror.db, { workspace: "w1", model: "m1", query: unit(1, 0), limit: 5 }),
		).toEqual([]);
	});

	it("ranks by cosine and round-trips the vector and payload", () => {
		put(row("w1", "near", unit(1, 0.1)), row("w1", "far", unit(0, 1)), row("w1", "mid", unit(1, 1)));
		const hits = recallVectors.search(agent.mirror.db, { workspace: "w1", model: "m1", query: unit(1, 0), limit: 5 });
		expect(hits.map((hit) => hit.key)).toEqual(["near", "mid", "far"]);
		expect(hits[0].score).toBeCloseTo(0.995, 2);
		expect(hits[0].payload).toBe('{"key":"near"}');
		expect(recallVectors.count(agent.mirror.db, "w1", "m1")).toBe(3);
	});

	it("never scores another workspace's vectors, even identical ones", () => {
		put(row("w1", "mine", unit(1, 0)), row("w2", "theirs", unit(1, 0)));
		const hits = (workspace: string) =>
			recallVectors.search(agent.mirror.db, { workspace, model: "m1", query: unit(1, 0), limit: 5 });
		expect(hits("w1").map((hit) => hit.key)).toEqual(["mine"]);
		expect(hits("w2").map((hit) => hit.key)).toEqual(["theirs"]);
		expect(hits("w3")).toEqual([]);
	});

	it("filters by store, minimum score and model, and carries a memory's scope", () => {
		put(
			row("w1", "g", unit(1, 0), { scope: "global" }),
			row("w1", "t", unit(1, 0), { store: "transcript", session: "s1" }),
			row("w1", "weak", unit(0.1, 1)),
			row("w1", "other-model", unit(1, 0), { model: "m2" }),
		);
		const search = (extra: Partial<recallVectors.VectorQuery>) =>
			recallVectors.search(agent.mirror.db, { workspace: "w1", model: "m1", query: unit(1, 0), limit: 5, ...extra });
		expect(search({ minScore: 0.5 }).map((hit) => hit.key)).toEqual(["g", "t"]);
		expect(search({ stores: ["transcript"] }).map((hit) => hit.session)).toEqual(["s1"]);
		expect(search({ minScore: 0.5 })[0].scope).toBe("global");
	});

	it("replaces a key's vector, lists known hashes and prunes keys no longer wanted", () => {
		put(row("w1", "a", unit(1, 0)), row("w1", "b", unit(0, 1)));
		put(row("w1", "a", unit(0, 1), { hash: "new" }));
		expect(recallVectors.known(agent.mirror.db, "w1", "memory", "m1")).toEqual(
			new Map([
				["a", "new"],
				["b", "h-b"],
			]),
		);
		agent.mirror.transaction(() => recallVectors.prune(agent.mirror.db, "w1", "memory", "m1", new Set(["a"])));
		expect([...recallVectors.known(agent.mirror.db, "w1", "memory", "m1").keys()]).toEqual(["a"]);
	});
});

it("keeps a deterministic top list, filters focused summaries, and drops non-finite vectors", () => {
	const rows = Array.from({ length: 250 }, (_, index) =>
		row("w1", String(index), unit(1, index % 25), { store: index % 2 ? "memory" : "transcript", session: "s1" }),
	);
	put(
		...rows,
		row("w1", "invalid", new Float32Array([Infinity, 0])),
		row("w1", "summary", unit(1, 0), { store: "summary", session: "s2" }),
		row("w1", "other", unit(1, 0), { store: "archive", session: "s2" }),
	);
	const search = (focus?: ReadonlySet<string>) =>
		recallVectors.search(agent.mirror.db, {
			workspace: "w1",
			model: "m1",
			query: unit(1, 0),
			limit: 37,
			sessions: new Set(["s1"]),
			summarySessions: focus,
		});
	const expected = rows
		.sort((a, b) => b.vector[0] - a.vector[0] || (a.key < b.key ? -1 : 1))
		.slice(0, 37)
		.map((r) => r.key);
	expect(search(new Set(["s1"])).map((h) => h.key)).toEqual(expected);
	expect(search().map((h) => h.key)).toContain("summary");
});
