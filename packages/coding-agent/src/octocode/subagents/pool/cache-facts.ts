import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "@octocodeai/octocode-common/atomic-file";
import { PRIVATE_FILE_MODE } from "@octocodeai/octocode-common/file-mode";
import { errorMessage, isRecord } from "@octocodeai/octocode-contracts/guards";
import { requireRustCoreNapi } from "../../../core/rust-core/napi-bridge.ts";
import type { ChildSession } from "../process/session.ts";
import type { RustCacheFacts, RustCacheState } from "./rust-pool-types.ts";

/**
 * The cache facts the runtime kept for an agent, saved beside its conversation (`<session dir>/cache-ledger.json`):
 * a finished agent's state is the runtime's rule applied to them, in this process or the next one, and a resumed run
 * continues the same ledger entry. TypeScript only stores and relays them; the rule lives in the runtime.
 */
const FACTS_FILE = "cache-ledger.json";

const count = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const text = (value: unknown): value is string => typeof value === "string";

/** Facts read from disk are checked field by field: a record that does not match is no record. */
function parseCacheFacts(value: unknown): RustCacheFacts | undefined {
	if (!isRecord(value)) return undefined;
	const { provider, model, cacheKey, lifetimeMs, requestAtMs, promptTokens, cacheReadTokens, cacheWriteTokens } = value;
	const moved = value.prefixMoved;
	if (
		!text(provider) ||
		!text(model) ||
		!count(requestAtMs) ||
		!count(promptTokens) ||
		!count(cacheReadTokens) ||
		!count(cacheWriteTokens) ||
		!count(value.requests) ||
		typeof value.reportedCache !== "boolean" ||
		(cacheKey !== undefined && !text(cacheKey)) ||
		(lifetimeMs !== undefined && !count(lifetimeMs)) ||
		(moved !== undefined && moved !== "model" && moved !== "key" && moved !== "compaction")
	)
		return undefined;
	return {
		provider,
		model,
		requestAtMs,
		promptTokens,
		cacheReadTokens,
		cacheWriteTokens,
		requests: value.requests,
		reportedCache: value.reportedCache,
		...(cacheKey !== undefined ? { cacheKey } : {}),
		...(lifetimeMs !== undefined ? { lifetimeMs } : {}),
		...(moved !== undefined ? { prefixMoved: moved } : {}),
	};
}

/** Where the facts of the agent whose conversation is saved in `folder` are kept. */
const cacheFactsFile = (folder: string): string => path.join(folder, FACTS_FILE);

/** The facts saved in session folder `folder`, or undefined when none were saved or the record is unreadable. */
export function readCacheFactsIn(folder: string): RustCacheFacts | undefined {
	try {
		return parseCacheFacts(JSON.parse(fs.readFileSync(cacheFactsFile(folder), "utf8")));
	} catch {
		return undefined;
	}
}

export const readCacheFacts = (session: ChildSession): RustCacheFacts | undefined => readCacheFactsIn(session.dir);

/**
 * Saves the facts a run settled with. Best effort: a folder that cannot be written (a full disk) never fails the run's
 * report, and the reason is returned. The record of an earlier run is removed then, so a stale one cannot report warm:
 * the agent's state is unknown, not wrong.
 */
export function writeCacheFacts(session: ChildSession, facts: RustCacheFacts): string | undefined {
	try {
		fs.mkdirSync(session.dir, { recursive: true, mode: 0o700 });
		atomicWriteFileSync(cacheFactsFile(session.dir), JSON.stringify(facts), { mode: PRIVATE_FILE_MODE });
		return undefined;
	} catch (error) {
		try {
			fs.rmSync(cacheFactsFile(session.dir), { force: true });
		} catch {
			// Nothing more can be done in a folder that cannot be changed.
		}
		return errorMessage(error);
	}
}

/** The runtime's cache rule applied to `facts` at `now` (epoch ms). Throws `RustRuntimeMissingError` when the addon is not built. */
export function cacheStateOf(facts: RustCacheFacts, now: number): RustCacheState | undefined {
	const addon = requireRustCoreNapi();
	if (typeof addon.cacheState !== "function") return undefined;
	return JSON.parse(addon.cacheState(JSON.stringify(facts), Math.max(0, Math.floor(now)))) as RustCacheState;
}
