import fs from "node:fs";
import path from "node:path";
import { fauxAssistantMessage, type SimpleStreamOptions, type TranscriptContext } from "@octocodeai/octocode-ai";
import { PROMPT_CACHE_KEY_ENV } from "@octocodeai/octocode-ai/utils/cache-policy";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Lingering } from "../../src/octocode/subagents/linger.ts";
import type { AgentRuns } from "../../src/octocode/subagents/claim.ts";
import { agentCacheRows, agentCacheText, cacheView, savedCacheText } from "../../src/octocode/subagents/agent-cache.ts";
import type { SessionChild } from "../../src/octocode/child-sessions/session-children.ts";
import { cacheStateOf, readCacheFacts, writeCacheFacts } from "../../src/octocode/subagents/pool/cache-facts.ts";
import type { RustCacheFacts } from "../../src/octocode/subagents/pool/rust-pool-types.ts";
import { childSession } from "../../src/octocode/subagents/process/session.ts";
import { formatCost } from "../../src/octocode/shared/format.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { baseEnv, prepareChild } from "./agent-context/capture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { childRunOf, fauxModel } from "./run-host/harness.ts";
import { hostRuns, type PooledChild, poolFor, pooledChild } from "./run-host/pool-harness.ts";

const open: PooledChild[] = [];
const cleanups: Array<() => void> = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const each of open.splice(0)) {
		await each.pool.close();
		each.prepared.cleanup();
	}
	for (const cleanup of cleanups.splice(0)) cleanup();
});

const MINUTE = 60_000;
const PRICES = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const find = (provider: string, id: string) => (provider === "faux" && id === "faux-1" ? { cost: PRICES } : undefined);

/** A finished child of the session as its entries record it, with the transcript the runtime wrote. */
const finishedChild = (child: PooledChild, patch: Partial<SessionChild> = {}): SessionChild => ({
	id: child.run.identity.id,
	profile: "implementer",
	goal: "",
	status: "done",
	transcript: child.sessionFile()!,
	...patch,
});

/** The sources of a session whose only agent is `children`; nothing runs or lingers. */
const sourcesOf = (children: SessionChild[]) => ({
	running: () => [],
	lingering: () => [],
	children: () => children,
	live: () => undefined,
	find,
});

const facts = (patch: Partial<RustCacheFacts> = {}): RustCacheFacts => ({
	provider: "faux",
	model: "faux-1",
	lifetimeMs: 5 * MINUTE,
	requestAtMs: 1_000_000,
	promptTokens: 40_000,
	cacheReadTokens: 0,
	cacheWriteTokens: 40_000,
	requests: 1,
	reportedCache: true,
	...patch,
});

describe.runIf(hostRuns)("cache state of a hosted agent", () => {
	it("is saved with the child's conversation and read by the runtime's rule: warm 60 s after the last request, cold past 90% of the lifetime", async () => {
		const child = await pooledChild("implementer", { identity: { promptCacheKey: "group-1" } });
		open.push(child);
		child.faux.setResponses([() => fauxAssistantMessage("Done: all done")]);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();

		const saved = readCacheFacts(childSession(child.run.identity))!;
		expect(saved).toMatchObject({
			provider: "faux",
			model: "faux-1",
			cacheKey: "group-1",
			lifetimeMs: 5 * MINUTE,
			requests: 1,
			reportedCache: true,
		});
		expect(saved.promptTokens).toBe(outcome.usage.input + outcome.usage.cacheRead + outcome.usage.cacheWrite);
		expect(saved.cacheWriteTokens).toBe(outcome.usage.cacheWrite);
		// The saved time is the request's: inside the run.
		expect(saved.requestAtMs).toBeGreaterThan(Date.now() - 60_000);

		const at = (afterMs: number) => cacheStateOf(saved, saved.requestAtMs + afterMs)!;
		expect(at(60_000)).toMatchObject({ state: "warm", remainingMs: 210_000, cachedPrefixTokens: saved.promptTokens });
		expect(at(60_000).warmUntilMs).toBe(saved.requestAtMs + 270_000);
		expect(at(270_000 - 1).state).toBe("warm");
		expect(at(270_000)).toMatchObject({ state: "cold", coldCause: "expired" });
		expect(at(5 * MINUTE).state).toBe("cold");
	}, 120_000);

	it("coordinate lists a finished, resumable child as warm 60 s after its request and cold after the lifetime", async () => {
		const child = await pooledChild("implementer");
		open.push(child);
		child.faux.setResponses([() => fauxAssistantMessage("Done: all done")]);
		await child.execute();
		const saved = readCacheFacts(childSession(child.run.identity))!;
		const sources = sourcesOf([finishedChild(child)]);

		const warm = agentCacheRows(sources, saved.requestAtMs + 60_000);
		expect(warm).toHaveLength(1);
		expect(warm[0]).toMatchObject({
			id: child.run.identity.id,
			lifecycle: "finished",
			view: { state: { state: "warm", remainingMs: 210_000, cachedPrefixTokens: saved.promptTokens } },
		});
		// Catalog prices: a follow-up reads the cached prefix at the read rate warm and rewrites it at the write rate cold.
		const dollars = (rate: number) => formatCost({ cost: (saved.promptTokens * rate) / 1_000_000, unpriced: false });
		expect(warm[0].view).toMatchObject({ warmCost: dollars(PRICES.cacheRead), coldCost: dollars(PRICES.cacheWrite) });

		const cold = agentCacheRows(sources, saved.requestAtMs + 5 * MINUTE);
		expect(cold[0]).toMatchObject({ lifecycle: "finished", view: { state: { state: "cold", coldCause: "expired" } } });

		// The tool's reply carries the block, evaluated at the tool's own clock.
		const fake = fakeHost();
		const team = new Team(fake.api, baseEnv(child.prepared.fx));
		registerCollab(fake.api, team, {
			budgets: { grant: () => "unused", usage: () => undefined, cache: () => agentCacheText(sources) },
		});
		const ctx = fakeCtx({ cwd: child.prepared.fx.cwd });
		await fake.emit("session_start", {}, ctx);
		cleanups.push(() => void fake.emit("session_shutdown", {}, ctx));
		team.join("lead");
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(saved.requestAtMs + 60_000);
		const reply = await fake.tools.get("coordinate").execute("call-1", { action: "list" }, undefined, undefined, ctx);
		const text = reply.content.map((part: { text: string }) => part.text).join("");
		expect(text).toContain(agentCacheText(sources, saved.requestAtMs + 60_000));
		vi.setSystemTime(saved.requestAtMs + 5 * MINUTE);
		const later = await fake.tools.get("coordinate").execute("call-2", { action: "list" }, undefined, undefined, ctx);
		expect(later.content.map((part: { text: string }) => part.text).join("")).toContain(
			agentCacheText(sources, saved.requestAtMs + 5 * MINUTE),
		);
		expect(agentCacheText(sources, saved.requestAtMs + 60_000)).not.toBe(
			agentCacheText(sources, saved.requestAtMs + 5 * MINUTE),
		);
	}, 120_000);

	it("is unknown for a provider that reports no cache activity", async () => {
		const child = await pooledChild("implementer", { identity: { cachePreferences: { cacheRetention: "none" } } });
		open.push(child);
		child.faux.setResponses([() => fauxAssistantMessage("Done: all done")]);
		const outcome = await child.execute();
		expect(outcome.usage.cacheRead + outcome.usage.cacheWrite).toBe(0);
		const saved = readCacheFacts(childSession(child.run.identity))!;
		expect(saved).toMatchObject({ requests: 1, reportedCache: false });
		const [row] = agentCacheRows(sourcesOf([finishedChild(child)]), saved.requestAtMs + 1_000);
		expect(row).toMatchObject({ lifecycle: "finished", view: { state: { state: "unknown" } } });
		expect(row.view).not.toHaveProperty("warmCost");
	}, 120_000);

	it("a resumed child continues the saved ledger after a restart: same cache key and history, cache read above zero, warm again", async () => {
		const shared = fauxModel();
		const prepared = await prepareChild("implementer", "implementer");
		cleanups.push(() => prepared.cleanup());
		const identity = { promptCacheKey: "group-1" };
		const first = poolFor(prepared, childRunOf(prepared, { identity }), shared);
		// The key reaches the provider layer through the child's environment, as a process child's does (`PROMPT_CACHE_KEY_ENV`).
		const seen: Array<{
			context: TranscriptContext;
			options: SimpleStreamOptions | undefined;
			key: string | undefined;
		}> = [];
		const reply = (text: string) => (context: TranscriptContext, options: SimpleStreamOptions | undefined) => (
			seen.push({ context, options, key: process.env[PROMPT_CACHE_KEY_ENV] }),
			fauxAssistantMessage(text)
		);
		shared.faux.setResponses([reply("Done: first answer")]);
		const firstOutcome = await first.execute();
		expect(firstOutcome.usage.cacheRead).toBe(0);
		const session = childSession(first.run.identity);
		const before = readCacheFacts(session)!;
		expect(before.requests).toBe(1);
		await first.pool.close();

		// A restart: a new pool and a new run object read the saved record; the remote cache (the faux provider) lives on.
		const resumed = { ...childRunOf(prepared, { identity }), task: "and now the follow-up" };
		const second = poolFor(prepared, resumed, shared);
		open.push(second);
		let live: RustCacheFacts | undefined;
		shared.faux.setResponses([
			(context, options) => (
				(live = second.pool.cacheFacts(resumed.identity.id)),
				reply("Done: second answer")(context, options)
			),
		]);
		const secondOutcome = await second.execute();
		expect(secondOutcome.error).toBeUndefined();

		expect(seen).toHaveLength(2);
		expect(seen[1].key).toBe("group-1");
		expect(seen[1].options?.sessionId).toBe(seen[0].options?.sessionId);
		// The first request's history leads the second, byte for byte (the system message's own clock aside).
		const history = seen[0].context.messages;
		const bytes = (messages: typeof history) =>
			JSON.stringify(messages.map((message) => (message.role === "system" ? { ...message, timestamp: 0 } : message)));
		expect(history.length).toBeGreaterThan(1);
		expect(bytes(seen[1].context.messages.slice(0, history.length))).toBe(bytes(history));
		expect(secondOutcome.usage.cacheRead).toBeGreaterThan(0);

		// While the resumed run waited for its first reply, the runtime showed the entry it continues, still warm.
		expect(live).toMatchObject({ requests: 1, requestAtMs: before.requestAtMs, cacheKey: "group-1" });
		expect(cacheStateOf(live!, before.requestAtMs + MINUTE)?.state).toBe("warm");

		const after = readCacheFacts(session)!;
		expect(after.requests).toBe(2);
		expect(after.requestAtMs).toBeGreaterThanOrEqual(before.requestAtMs);
		expect(after.cacheReadTokens).toBeGreaterThan(0);
		expect(cacheStateOf(after, after.requestAtMs + MINUTE)?.state).toBe("warm");
		expect(cacheStateOf(after, after.requestAtMs + 5 * MINUTE)?.state).toBe("cold");
	}, 120_000);

	it("a resumed child with another cache key is listed cold, caused by the key, until its next reply", async () => {
		const shared = fauxModel();
		const prepared = await prepareChild("implementer", "implementer");
		cleanups.push(() => prepared.cleanup());
		const first = poolFor(prepared, childRunOf(prepared, { identity: { promptCacheKey: "group-1" } }), shared);
		shared.faux.setResponses([() => fauxAssistantMessage("Done: first answer")]);
		await first.execute();
		await first.pool.close();
		const session = childSession(first.run.identity);

		const resumed = { ...childRunOf(prepared, { identity: { promptCacheKey: "group-2" } }), task: "follow-up" };
		const second = poolFor(prepared, resumed, shared);
		open.push(second);
		let live: RustCacheFacts | undefined;
		shared.faux.setResponses([
			() => ((live = second.pool.cacheFacts(resumed.identity.id)), fauxAssistantMessage("Done: again")),
		]);
		await second.execute();
		// While the resumed run waits for its first reply, the entry it continues no longer matches the key it will send.
		expect(cacheStateOf(live!, live!.requestAtMs + MINUTE)).toMatchObject({ state: "cold", coldCause: "key_changed" });
		// Its reply wrote a new entry under the new key: warm again.
		const after = readCacheFacts(session)!;
		expect(after).toMatchObject({ cacheKey: "group-2", requests: 2 });
		expect(after.prefixMoved).toBeUndefined();
		expect(cacheStateOf(after, after.requestAtMs + MINUTE)?.state).toBe("warm");
	}, 120_000);

	it("the report's follow-up line and the lingering list carry the saved state of the finished child", async () => {
		const child = await pooledChild("implementer");
		open.push(child);
		child.faux.setResponses([() => fauxAssistantMessage("Done: all done")]);
		await child.execute();
		const saved = readCacheFacts(childSession(child.run.identity))!;

		const home = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "cache-home-"));
		const previous = process.env.OCTOCODE_HOME;
		process.env.OCTOCODE_HOME = home;
		cleanups.push(() => {
			if (previous === undefined) delete process.env.OCTOCODE_HOME;
			else process.env.OCTOCODE_HOME = previous;
			fs.rmSync(home, { recursive: true, force: true });
		});
		const runs = { session: "s-1", limits: { lingerSeconds: 600 } } as unknown as AgentRuns;
		const lingering = new Lingering(
			runs,
			{} as never,
			(signal) => signal ?? new AbortController().signal,
			() => undefined,
			() => new Map(),
		);
		const ctx = {
			cwd: child.prepared.fx.cwd,
			sessionManager: { getSessionId: () => "s-1" },
			modelRegistry: { find: (provider: string, id: string) => find(provider, id) },
			ui: { notify: () => undefined },
		} as never;
		const note = lingering.window(
			{ ...child.run, route: undefined, teamNote: "", release: () => undefined } as never,
			ctx,
		)("done", undefined, { requests: 1, cost: "$0.01" });
		// The line carries the very text the runtime's rule gives for the saved facts at this moment.
		expect(note).toContain(savedCacheText(child.run.identity, find, Date.now()));
		expect(savedCacheText(child.run.identity, find, saved.requestAtMs + MINUTE)).not.toBe(
			savedCacheText(child.run.identity, find, saved.requestAtMs + 5 * MINUTE),
		);
		// The window is listed as lingering with the state read from the same saved record.
		const [row] = agentCacheRows(
			{ ...sourcesOf([]), lingering: () => lingering.windows() },
			saved.requestAtMs + MINUTE,
		);
		expect(row).toMatchObject({
			id: child.run.identity.id,
			lifecycle: "lingering",
			view: { state: { state: "warm" } },
		});
		lingering.close();
	}, 120_000);
});

describe("cache state from saved facts", () => {
	const folderOf = (): { folder: string; child: SessionChild } => {
		const folder = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "cache-facts-"));
		cleanups.push(() => fs.rmSync(folder, { recursive: true, force: true }));
		const transcript = path.join(folder, "2026_x_kid.jsonl");
		fs.writeFileSync(transcript, "{}\n");
		return { folder, child: { id: "kid", profile: "implementer", goal: "", status: "done", transcript } };
	};
	const stateOf = (patch: Partial<RustCacheFacts>, afterMs = MINUTE) => {
		const { folder, child } = folderOf();
		const base = facts(patch);
		expect(writeCacheFacts({ dir: folder, id: "kid" }, base)).toBeUndefined();
		return agentCacheRows(sourcesOf([child]), base.requestAtMs + afterMs)[0];
	};

	it("is warm for a saved record, and the record survives being read by new objects", () => {
		expect(stateOf({})).toMatchObject({
			lifecycle: "finished",
			view: { state: { state: "warm", remainingMs: 210_000 } },
		});
		expect(stateOf({ cacheReadTokens: 39_000, cacheWriteTokens: 1_000 }).view?.state.state).toBe("warm");
	});

	it("is cold after a model switch or a compaction that followed the last request", () => {
		expect(stateOf({ prefixMoved: "model" }).view?.state).toMatchObject({ state: "cold", coldCause: "model_changed" });
		expect(stateOf({ prefixMoved: "key" }).view?.state).toMatchObject({ state: "cold", coldCause: "key_changed" });
		expect(stateOf({ prefixMoved: "compaction" }).view?.state).toMatchObject({ state: "cold", coldCause: "compacted" });
	});

	it("is cold when the last reply used no cache and unknown when none ever did or the lifetime is not known", () => {
		expect(stateOf({ cacheWriteTokens: 0, cacheReadTokens: 0 }).view?.state).toMatchObject({
			state: "cold",
			coldCause: "no_cache_activity",
		});
		expect(stateOf({ reportedCache: false, cacheWriteTokens: 0 }).view?.state.state).toBe("unknown");
		const { lifetimeMs: _lifetime, ...unknownLifetime } = facts();
		expect(cacheView(unknownLifetime, 1_000_000, find)?.state.state).toBe("unknown");
	});

	it("leaves the estimate out when the catalog has no price, rather than showing zero", () => {
		expect(cacheView(facts(), 1_000_100, find)).toHaveProperty("warmCost");
		expect(cacheView(facts(), 1_000_100, () => undefined)).not.toHaveProperty("warmCost");
		expect(
			cacheView(facts(), 1_000_100, () => ({ cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
		).not.toHaveProperty("coldCost");
	});

	it("lists a running agent from the runtime's live entry, a lingering one with its window, and an unusable child as gone", () => {
		const { folder, child } = folderOf();
		writeCacheFacts({ dir: folder, id: "kid" }, facts());
		const now = 1_000_000 + MINUTE;
		const rows = agentCacheRows(
			{
				running: () => ["live-1", "live-2"],
				lingering: () => [
					{ id: "parked", folder, until: now + 2 * MINUTE },
					{ id: "expired", folder, until: now - 1 },
				],
				children: () => [
					child,
					{ ...child, id: "isolated", isolated: true },
					{ ...child, id: "runner", runner: "codex" },
					{ ...child, id: "no-transcript", transcript: path.join(folder, "missing.jsonl") },
					{ ...child, id: "still-running", status: "background" },
				],
				live: (id) => (id === "live-1" ? facts() : undefined),
				find,
			},
			now,
		);
		expect(rows.map((row) => [row.id, row.lifecycle])).toEqual([
			["live-1", "running"],
			["live-2", "running"],
			["parked", "lingering"],
			["kid", "finished"],
			["isolated", "gone"],
			["runner", "gone"],
			["no-transcript", "gone"],
		]);
		expect(rows[0].view?.state.state).toBe("warm");
		expect(rows[1].view).toBeUndefined();
		expect(rows[2]).toMatchObject({ windowMs: 2 * MINUTE, view: { state: { state: "warm" } } });
		expect(rows[3].view?.state.state).toBe("warm");
		expect(rows.slice(4).every((row) => row.view === undefined)).toBe(true);
	});

	it("gives a report's follow-up line the saved state, and nothing for an agent with no saved facts", () => {
		const scratch = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "cache-line-"));
		cleanups.push(() => fs.rmSync(scratch, { recursive: true, force: true }));
		const identity = { id: "kid", scratch };
		expect(savedCacheText(identity, find, 1_000_000)).toBe("");
		expect(writeCacheFacts(childSession(identity), facts())).toBeUndefined();
		const warm = savedCacheText(identity, find, 1_000_000 + MINUTE);
		const cold = savedCacheText(identity, find, 1_000_000 + 5 * MINUTE);
		expect(warm).not.toBe("");
		expect(cold).not.toBe(warm);
		expect(warm).toBe(savedCacheText(identity, find, 1_000_000 + MINUTE));
	});

	it("opens cache ledgers only for displayed children, even with a long history", () => {
		const { folder, child } = folderOf();
		writeCacheFacts({ dir: folder, id: "kid" }, facts());
		const children = Array.from({ length: 200 }, (_, i) => ({ ...child, id: `worker-${i}` }));
		const reads = vi.spyOn(fs, "readFileSync");
		const stats = vi.spyOn(fs, "statSync");
		try {
			const text = agentCacheText(sourcesOf(children), 1_000_100);
			expect(text).toContain("worker-190:");
			expect(text).not.toContain("worker-189:");
			expect(reads.mock.calls.filter(([file]) => String(file).endsWith("cache-ledger.json"))).toHaveLength(10);
			expect(stats.mock.calls.filter(([file]) => file === child.transcript)).toHaveLength(10);
		} finally {
			stats.mockRestore();
			reads.mockRestore();
		}
	});

	it("describes the last prompt without claiming that uncached tokens are cached", () => {
		const { folder, child } = folderOf();
		writeCacheFacts({ dir: folder, id: "kid" }, facts({ cacheWriteTokens: 0, cacheReadTokens: 1000 }));
		const sources = sourcesOf([child]);
		for (const now of [1_000_100, 1_000_000 + 5 * MINUTE]) {
			const text = agentCacheText(sources, now);
			expect(text).toContain("last prompt");
			expect(text).not.toContain("tokens cached");
		}
	});

	it("rejects a malformed record", () => {
		const { folder, child } = folderOf();
		fs.writeFileSync(path.join(folder, "cache-ledger.json"), JSON.stringify({ provider: "faux", requests: "many" }));
		expect(agentCacheRows(sourcesOf([child]), 1)[0].view).toBeUndefined();
	});
});

describe("the listing of many agents and a failed save", () => {
	it("lists only the most recent finished agents and counts the rest, whatever the session's size", () => {
		const { folder } = (() => {
			const dir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "cache-many-"));
			cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
			return { folder: dir };
		})();
		const children: SessionChild[] = [];
		for (let index = 0; index < 14; index++) {
			const transcript = path.join(folder, `t${index}.jsonl`);
			fs.writeFileSync(transcript, "{}\n");
			children.push({ id: `kid-${index}`, profile: "implementer", goal: "", status: "done", transcript });
		}
		children.push({ ...children[0], id: "gone-1", isolated: true }, { ...children[0], id: "gone-2", runner: "codex" });
		const text = agentCacheText(sourcesOf(children), 1);
		const listed = children.filter((child) => text.includes(`${child.id}:`)).map((child) => child.id);
		expect(listed).toEqual(Array.from({ length: 10 }, (_, index) => `kid-${index + 4}`));
		expect(text).toContain("6");
		// A session with only unusable agents still says so, without a row for each.
		expect(agentCacheText(sourcesOf(children.slice(14)), 1)).toContain("2");
		expect(agentCacheText(sourcesOf([]), 1)).toBe("");
	});

	it("drops the earlier record when the new one cannot be saved, so a stale warm state is never shown", () => {
		const folder = fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? "/tmp"), "cache-full-"));
		cleanups.push(() => fs.rmSync(folder, { recursive: true, force: true }));
		const session = { dir: folder, id: "kid" };
		expect(writeCacheFacts(session, facts())).toBeUndefined();
		expect(readCacheFacts(session)).toBeDefined();
		const full = vi.spyOn(fs, "mkdirSync").mockImplementation(() => {
			throw new Error("ENOSPC: no space left on device");
		});
		try {
			expect(writeCacheFacts(session, facts({ requests: 2 }))).toContain("ENOSPC");
		} finally {
			full.mockRestore();
		}
		expect(readCacheFacts(session)).toBeUndefined();
	});
});
