import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { CANDIDATE_TAG } from "../../src/octocode/memory/file/candidate-tags.ts";
import { MEMORY_PASS_TYPE, type SmallModel } from "../../src/octocode/memory/file/passes.ts";
import { consolidateDatabase } from "../../src/octocode/memory/db-pass/pass.ts";
import { pendingReviews } from "../../src/octocode/memory/db-pass/review-queue.ts";
import { memoryStore, type MemoryStore } from "../../src/octocode/memory/store.ts";
import { DAY_MS, emptyUsage } from "../../src/octocode/shared/util.ts";
import { fakeCtx } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

let cwd: string;
let store: MemoryStore;
const NOW = Date.UTC(2026, 10, 29);

beforeEach(() => {
	const root = tmp("memdbc-");
	cwd = path.join(root, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", path.join(root, "agent.db"));
	store = memoryStore(cwd);
});
afterEach(() => {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
});

function scripted(reply: string): SmallModel & { prompts: string[] } {
	const prompts: string[] = [];
	return {
		prompts,
		label: () => "faux/small",
		call: async (_ctx, request) => {
			prompts.push(request.text);
			return { text: reply, model: "faux/small", provider: "faux", modelId: "small", usage: emptyUsage() };
		},
	};
}

const note = (
	title: string,
	body: string,
	options: { keywords?: string; at?: number; scope?: "project" | "global" } = {},
) =>
	store.addMerged(
		{ scope: options.scope ?? "project", title, body, keywords: options.keywords ?? "", author: "agent" },
		options.at ?? NOW,
	);
/** Two notes that overlap enough to cluster. */
const pair = () => [
	note("Publish releases from the tarball", "Run the publish script from the tarball install check before tagging"),
	note(
		"Release publishing uses the tarball",
		"Publish script runs from the tarball install check, then tag the release",
	),
];

async function run(reply: string, trigger: "start" | "review" = "review") {
	const small = scripted(reply);
	const appendEntry = vi.fn();
	const api = { session: { appendEntry }, usage: { record: vi.fn() } } as never;
	const outcome = await consolidateDatabase(
		fakeCtx({ cwd }),
		{ api, store, env: process.env, small, timeoutMs: 5000, now: () => NOW },
		trigger,
	);
	return { outcome, small, appendEntry };
}
const ops = (...list: unknown[]) => JSON.stringify({ ops: list });
const live = () => store.list("all", 100).map((memory) => memory.id);

describe("database consolidation ops", () => {
	it("does not change a note again that the same reply already merged away", async () => {
		const [a, b] = pair();
		const { outcome, appendEntry } = await run(
			ops(
				{ op: "merge", targets: [a.id, b.id], title: "Publish from the tarball", body: "Publish, then tag." },
				{ op: "supersede", old: a.id, by: b.id, reason: "newer wording" },
			),
		);
		expect(outcome.text).toContain(`merged M${a.id}, M${b.id}`);
		expect(outcome.text).not.toContain("superseded");
		expect(outcome.text).toContain("1 skipped");
		expect(store.get(a.id)?.body).toContain("merged into M");
		// The session shows how much changed; which notes is in the record and in the reply to `/memory`.
		expect(appendEntry.mock.calls[0]?.[1]).toMatchObject({
			text: "Memory tidied: 1 change to saved notes.",
			applied: [expect.stringContaining(`merged M${a.id}`)],
		});
	});

	it("says nothing in the session when it changed nothing", async () => {
		pair();
		const { outcome, appendEntry } = await run(ops({ op: "noop" }));
		expect(outcome.text).toContain("no changes needed");
		expect(appendEntry.mock.calls[0]?.[1]).not.toHaveProperty("text");
	});

	it("merge writes one note and archives the sources, which restore exactly", async () => {
		const [a, b] = pair();
		const keywordsBefore = store.get(a.id)?.keywords;
		const { outcome, small } = await run(
			ops({
				op: "merge",
				targets: [a.id, b.id],
				title: "Publish from the tarball",
				body: "Run publish from the tarball, then tag.",
			}),
		);
		expect(small.prompts[0]).toContain(`M${a.id}`);
		expect(outcome.text).toContain(`merged M${a.id}, M${b.id}`);
		const merged = store.list("all").map((memory) => memory.title);
		expect(merged).toEqual(["Publish from the tarball"]);
		const archived = store.get(a.id)!;
		expect(archived.keywords).toContain("memory-retired");
		expect(archived.body).toContain("merged into M");
		// Never deleted: restore brings the original back, byte for byte.
		store.restore(a.id);
		store.restore(b.id);
		expect(store.get(a.id)?.body).toBe("Run the publish script from the tarball install check before tagging");
		expect(store.get(a.id)?.keywords).toBe(keywordsBefore);
		expect(live()).toContain(a.id);
	});

	it("supersede archives the old note with a link to the new one", async () => {
		const [old, newer] = pair();
		await run(ops({ op: "supersede", old: old.id, by: newer.id, reason: "the newer note replaces the flow" }));
		expect(live()).toEqual([newer.id]);
		expect(store.get(old.id)?.body).toContain(`superseded by M${newer.id}: the newer note replaces the flow`);
		expect(store.search("tarball").map((hit) => hit.id)).toEqual([newer.id]);
	});

	it("promote turns a candidate with company into a saved note, with its evidence", async () => {
		const [a] = pair();
		const candidate = note("Publish the release from the tarball install check", "session s1, entry e2.", {
			keywords: `${CANDIDATE_TAG} checkpoint`,
		});
		const { small } = await run(ops({ op: "promote", id: candidate.id, evidence: "M" + a.id + " already says it" }));
		expect(small.prompts[0]).toContain("candidate");
		const promoted = store.get(candidate.id)!;
		expect(promoted.keywords).not.toContain(CANDIDATE_TAG);
		expect(promoted.body).toContain(`Promoted: M${a.id} already says it`);
		expect(live()).toContain(candidate.id);
	});

	it("archives an agent note unused for over 60 days before asking the model, and only those", async () => {
		const stale = note("Zebra crossing paint colour", "Stripes are white", { at: NOW - 70 * DAY_MS });
		const fresh = note("Giraffe feeding times", "Leaves at noon", { at: NOW - 10 * DAY_MS });
		const { outcome } = await run(ops({ op: "noop" }));
		expect(outcome.text).toContain(`archived M${stale.id}`);
		expect(live()).toEqual([fresh.id]);
		expect(store.get(stale.id)?.body).toContain("unused for 60+ days");
	});

	it("add saves a new note; a duplicate add is skipped, not fatal; noop changes nothing", async () => {
		const [a] = pair();
		const unused = note("Zebra crossing paint colour", "Stripes are white", { at: NOW - 40 * DAY_MS });
		const added = await run(
			ops(
				{
					op: "add",
					scope: "project",
					kind: "fact",
					title: "Tags follow the tarball check",
					body: "Tag only after the install check passes.",
				},
				{ op: "add", scope: "project", kind: "fact", title: a.title, body: a.body },
			),
		);
		expect(added.outcome.text).toContain("added M");
		expect(added.outcome.text).toContain("1 skipped");
		expect(store.list("all").map((memory) => memory.title)).toContain("Tags follow the tarball check");
		const before = live();
		await run(ops({ op: "noop" }));
		expect(live()).toEqual(before);
		expect(store.get(unused.id)?.keywords).not.toContain("memory-retired");
	});
});

describe("safety", () => {
	it("never changes a pinned or global note: the change is queued for /memory review", async () => {
		const [a, b] = pair();
		const pinned = store.set(
			{
				title: "Pinned tarball rule",
				body: "Publish from the tarball install check",
				pinned: true,
				scope: "project",
				author: "user",
			},
			NOW,
		).memory;
		const global = note("Global tarball rule", "Publish script from the tarball install check, tag after", {
			scope: "global",
		});
		const old = note("Zebra crossing paint colour", "Stripes are white", { at: NOW - 40 * DAY_MS });
		const unusedPinned = store.set(
			{ title: "Pinned stripes", body: "paint colour white", pinned: true, scope: "project", author: "user" },
			NOW - 200 * DAY_MS,
		).memory;
		const { outcome } = await run(
			ops(
				{ op: "merge", targets: [a.id, pinned.id], title: "Merged", body: "x merged note" },
				{ op: "supersede", old: global.id, by: b.id, reason: "newer wording" },
			),
		);
		expect(outcome.text).toContain("2 changes");
		for (const id of [a.id, b.id, pinned.id, global.id, old.id, unusedPinned.id])
			expect(store.get(id)?.keywords).not.toContain("memory-retired");
		expect(store.get(pinned.id)?.pinned).toBe(true);
		expect(store.list("all").map((memory) => memory.title)).not.toContain("Merged");
		const queued = pendingReviews(store, NOW);
		expect(queued.map((entry) => entry.why)).toEqual([`M${pinned.id} is pinned`, `M${global.id} is global`]);
		// A pinned note is never archived for lack of use either.
	});

	it("refuses a reply with no valid op: nothing changes and the failure is recorded", async () => {
		const [a, b] = pair();
		const bad = ops({
			op: "split",
			id: 9999,
			parts: [
				{ title: "One", body: "a" },
				{ title: "Two", body: "b" },
			],
		});
		const { outcome, appendEntry } = await run(bad);
		expect(outcome.error).toContain("refused");
		expect(outcome.error).toContain("M9999");
		expect(live()).toEqual([b.id, a.id]);
		expect(appendEntry).toHaveBeenCalledWith(
			MEMORY_PASS_TYPE,
			expect.objectContaining({ pass: "db-consolidation", error: expect.any(String) }),
		);
		for (const [reply, pattern] of [
			["not json", /not JSON/],
			[ops({ op: "merge", targets: [a.id] }), /\/ops\/0 \(merge\)/],
			[ops({ op: "delete", id: a.id }), /got "delete"/],
			[ops({ op: "split", id: a.id, parts: [] }), /\/ops\/0 \(split\)\/parts/],
		] as const) {
			const result = await run(reply);
			expect(result.outcome.error).toMatch(pattern);
			expect(result.appendEntry).toHaveBeenCalledWith(
				MEMORY_PASS_TYPE,
				expect.objectContaining({
					pass: "db-consolidation",
					model: "faux/small",
					error: expect.stringMatching(pattern),
				}),
			);
		}
		expect(live()).toEqual([b.id, a.id]);
	});

	it("applies the valid ops of a reply and skips the invalid one", async () => {
		const [a, b] = pair();
		const { outcome, appendEntry } = await run(
			ops(
				{ op: "supersede", old: a.id, by: 9999, reason: "newer wording" },
				{ op: "add", scope: "project", kind: "fact", title: "Tarball check", body: "Install the tarball first." },
			),
		);
		expect(outcome.error).toBeUndefined();
		expect(outcome.text).toContain("added M");
		expect(outcome.text).toContain("1 skipped");
		expect(live()).toContain(a.id);
		expect(live()).toContain(b.id);
		expect(store.list("all").map((memory) => memory.title)).toContain("Tarball check");
		expect(appendEntry.mock.calls[0]?.[1]).toMatchObject({ skipped: [expect.stringContaining("M9999")] });
	});

	it("a reply with no valid op does not spend the day's lease", async () => {
		pair();
		const refused = await run(ops({ op: "supersede", old: 8888, by: 9999, reason: "nothing" }), "start");
		expect(refused.outcome.error).toContain("refused");
		const again = await run(ops({ op: "noop" }), "start");
		expect(again.small.prompts).toHaveLength(1);
		expect((await run(ops({ op: "noop" }), "start")).small.prompts).toHaveLength(0);
	});

	it("refuses an op naming a note another op of the reply already retires", async () => {
		const [a, b] = pair();
		const { outcome } = await run(
			ops(
				{ op: "merge", targets: [a.id, b.id], title: "Publish from the tarball", body: "Publish, then tag." },
				{ op: "supersede", old: a.id, by: b.id, reason: "newer wording" },
			),
		);
		expect(outcome.text).toContain("1 skipped");
	});

	it("caps the ops that change something per run", async () => {
		const [a] = pair();
		const many = Array.from({ length: 11 }, (_, index) => ({
			op: "add",
			scope: "project",
			kind: "fact",
			title: `Distinct note number ${index}`,
			body: `Fact ${index} stands alone.`,
		}));
		const { outcome } = await run(ops(...many));
		expect(outcome.error).toContain("over the 10 allowed");
		expect(live()).toContain(a.id);
	});

	it("a shed request is no failure: nothing recorded or shown, and the next trigger asks again", async () => {
		pair();
		const small: SmallModel = {
			label: () => "faux/small",
			call: async () => ({ error: "background request shed for p: 20 requests per minute.", shed: true }),
		};
		const appendEntry = vi.fn();
		const ctx = fakeCtx({ cwd });
		const api = { session: { appendEntry }, usage: { record: vi.fn() } } as never;
		const outcome = await consolidateDatabase(
			ctx,
			{ api, store, env: process.env, small, timeoutMs: 5000, now: () => NOW },
			"start",
		);
		expect(outcome.error).toBeUndefined();
		expect(appendEntry).not.toHaveBeenCalled();
		expect(ctx.ui.notes).toEqual([]);
		expect((await run(ops({ op: "noop" }), "start")).small.prompts).toHaveLength(1);
	});

	it("tells the user a pass once: the recorded entry is the line, with no extra notification", async () => {
		pair();
		const small: SmallModel = { label: () => "faux/small", call: async () => ({ error: "overloaded" }) };
		const appendEntry = vi.fn();
		const ctx = fakeCtx({ cwd });
		const api = { session: { appendEntry }, usage: { record: vi.fn() } } as never;
		await consolidateDatabase(ctx, { api, store, env: process.env, small, timeoutMs: 5000, now: () => NOW }, "start");
		expect(appendEntry).toHaveBeenCalledTimes(1);
		expect(ctx.ui.notes).toEqual([]);
	});

	it("accepts M<id> strings, array/null keywords, and null optional fields emitted by small models", async () => {
		const [a, b] = pair();
		const { outcome } = await run(
			ops({
				op: "merge",
				targets: [`M${a.id}`, `m${b.id}`],
				title: "Publish from the tarball",
				body: "Run publish from the tarball, then tag.",
				keywords: ["tarball", "publish", "release"],
				kind: null,
			}),
		);
		expect(outcome.error).toBeUndefined();
		expect(outcome.text).toContain(`merged M${a.id}, M${b.id}`);
		const merged = store.list("all");
		expect(merged).toHaveLength(1);
		expect(merged[0]?.title).toBe("Publish from the tarball");
		expect(merged[0]?.keywords).toContain("tarball publish release");
	});

	it("runs once a day on its lease, again on /memory review, and without a model does nothing", async () => {
		pair();
		expect((await run(ops({ op: "noop" }), "start")).small.prompts).toHaveLength(1);
		expect((await run(ops({ op: "noop" }), "start")).small.prompts).toHaveLength(0);
		expect((await run(ops({ op: "noop" }), "review")).small.prompts).toHaveLength(1);
		const api = { session: { appendEntry: vi.fn() }, usage: { record: vi.fn() } } as never;
		const none = await consolidateDatabase(
			fakeCtx({ cwd }),
			{ api, store, env: process.env, small: undefined, timeoutMs: 1 },
			"review",
		);
		expect(none.ran).toBe(false);
	});
});

describe("candidates in clusters", () => {
	const candidateNote = () =>
		note("Publish the release from the tarball install check", "session s1, entry e2.", {
			keywords: `${CANDIDATE_TAG} checkpoint`,
		});

	it("shows a candidate inside its cluster, tagged, even when the cluster is larger than its size", async () => {
		const others = Array.from({ length: 8 }, (_, index) =>
			note(
				`Publish the release from the tarball install check ${index}`,
				"Run the publish script then tag the release.",
			),
		);
		const candidate = candidateNote();
		const { small } = await run(ops({ op: "noop" }));
		const prompt = small.prompts[0];
		const cluster = prompt.slice(prompt.indexOf("Cluster 1:"), prompt.indexOf("## Long notes"));
		expect(cluster).toMatch(new RegExp(`- M${candidate.id} \\([^)]*candidate`));
		expect(cluster.match(/^- M/gm)!.length).toBeLessThanOrEqual(6);
		expect(cluster).toContain(`M${others[7].id}`);
		expect(prompt).not.toContain("## Candidates");
	});

	it("merges a candidate with a note of its cluster", async () => {
		const [a] = pair();
		const candidate = candidateNote();
		const { outcome } = await run(
			ops({
				op: "merge",
				targets: [a.id, candidate.id],
				title: "Publish from the tarball",
				body: "Publish from the tarball install check, then tag.",
			}),
		);
		expect(outcome.text).toContain(`merged M${a.id}, M${candidate.id}`);
		expect(store.list("all").map((memory) => memory.title)).toContain("Publish from the tarball");
		expect(store.get(candidate.id)?.body).toContain("merged into M");
	});

	it("supersede by a candidate promotes it before retiring the old note", async () => {
		const [a] = pair();
		const candidate = candidateNote();
		await run(ops({ op: "supersede", old: a.id, by: candidate.id, reason: "the candidate states the full rule" }));
		expect(store.get(candidate.id)?.keywords).not.toContain(CANDIDATE_TAG);
		expect(live()).toContain(candidate.id);
		expect(live()).not.toContain(a.id);
	});

	it("holds a merge or supersede of a user's note for review", async () => {
		const [a] = pair();
		const mine = store.addMerged(
			{
				scope: "project",
				title: "Tarball release publishing",
				body: "Publish script from the tarball, then tag.",
				author: "user",
			},
			NOW,
		);
		const { outcome } = await run(
			ops(
				{ op: "merge", targets: [a.id, mine.id], title: "Publish from the tarball", body: "Publish, then tag." },
				{ op: "supersede", old: mine.id, by: a.id, reason: "the other wording is newer" },
			),
		);
		expect(outcome.text).toContain("queued for /memory review");
		expect(pendingReviews(store, NOW).length).toBeGreaterThan(0);
		expect(live()).toContain(mine.id);
		expect(live()).toContain(a.id);
	});

	it("a merge keeps the narrowest scope of its sources", async () => {
		const project = note(
			"Publish releases from the tarball",
			"Run the publish script from the tarball install check before tagging",
		);
		const [, other] = pair();
		const { outcome } = await run(
			ops({
				op: "merge",
				targets: [project.id, other.id],
				title: "Publish from the tarball",
				body: "Publish, then tag.",
			}),
		);
		const merged = store.list("all").find((memory) => memory.title === "Publish from the tarball");
		expect(outcome.text).toContain("merged");
		expect(merged?.scope).toBe("project");
	});
});

describe("memory store retag and titles", () => {
	it("titles lists saved notes, not candidates or retired notes", () => {
		const saved = note("Saved note about tarballs", "A body.");
		const candidate = note("Candidate about tarballs", "A body.", { keywords: CANDIDATE_TAG });
		const retired = note("Retired note about tarballs", "A body.");
		store.retire(retired.id, "obsolete", NOW);
		expect(store.titles().map((entry) => entry.id)).toEqual([saved.id]);
		expect(store.titles().map((entry) => entry.id)).not.toContain(candidate.id);
	});

	it("promote and restore keep a note's source anchors", () => {
		const { memory } = store.set(
			{
				scope: "project",
				title: "Anchored candidate",
				body: "Seen in a session.",
				keywords: CANDIDATE_TAG,
				author: "agent",
			},
			NOW,
			undefined,
			["transcript:s1/e1"],
		);
		store.finalizeSources(memory);
		expect(store.sourcesOf(memory)).toEqual(["transcript:s1/e1"]);
		const promoted = store.promote(memory.id, "holds beyond one task", NOW + 1);
		expect(store.sourcesOf(promoted)).toEqual(["transcript:s1/e1"]);
		const retired = store.retire(memory.id, "obsolete", NOW + 2);
		expect(store.sourcesOf(retired)).toEqual(["transcript:s1/e1"]);
		const restored = store.restore(memory.id, NOW + 3);
		expect(store.sourcesOf(restored)).toEqual(["transcript:s1/e1"]);
	});

	it("a merge keeps the anchors of its sources", async () => {
		const [a, b] = pair();
		const updated = store.set({ id: a.id, author: "agent" }, NOW + 1, undefined, ["transcript:s1/e1"]).memory;
		store.finalizeSources(updated);
		await run(
			ops({ op: "merge", targets: [a.id, b.id], title: "Publish from the tarball", body: "Publish, then tag." }),
		);
		const merged = store.list("all").find((memory) => memory.title === "Publish from the tarball")!;
		expect(store.sourcesOf(merged)).toEqual(["transcript:s1/e1"]);
	});

	it("refuses a secret in a promote's evidence", () => {
		const candidate = note("Candidate about tarballs", "A body.", { keywords: CANDIDATE_TAG });
		expect(() => store.promote(candidate.id, "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789", NOW)).toThrow(
			/secret/,
		);
	});
});
