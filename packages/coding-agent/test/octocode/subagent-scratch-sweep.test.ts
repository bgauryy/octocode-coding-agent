import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import {
	agentScratch,
	MAX_SCRATCH_BYTES,
	scratchNames,
	scratchRoot,
	sweepScratch,
} from "../../src/octocode/subagents/handoff/scratch.ts";
import { DAY_MS } from "../../src/octocode/shared/util.ts";
import { tmp } from "./helpers.ts";

/** A finished child's scratch folder: its transcript in `session/` and its report, all written `ageDays` ago unless `fresh` names one written now. */
function scratchFolder(root: string, id: string, ageDays: number, fresh?: "transcript" | "report"): string {
	const dir = path.join(root, id);
	const session = path.join(dir, "session");
	fs.mkdirSync(session, { recursive: true });
	const transcript = path.join(session, `2026-01-01T00-00-00-000Z_${id}.jsonl`);
	const report = path.join(dir, "report.md");
	fs.writeFileSync(transcript, "{}\n");
	fs.writeFileSync(report, "done: report\n");
	const old = new Date(Date.now() - ageDays * DAY_MS);
	for (const file of [transcript, report, session, dir]) fs.utimesSync(file, old, old);
	const now = new Date();
	if (fresh === "transcript") fs.utimesSync(transcript, now, now);
	if (fresh === "report") fs.utimesSync(report, now, now);
	return dir;
}

afterEach(() => {
	vi.unstubAllEnvs();
});

describe("the subagent scratch sweep", () => {
	it("sweeps and names the folders under the team workspace the scratch folders are written to", async () => {
		const cwd = tmp("octocode-scratch-cwd-");
		const team = tmp("octocode-scratch-team-");
		vi.stubEnv("OCTOCODE_TEAM_WORKSPACE", team);
		const dir = agentScratch(cwd, "general-team")!;
		expect(canonicalPath(path.dirname(dir))).toBe(canonicalPath(scratchRoot(cwd)));
		expect(scratchNames(cwd)).toContain("general-team");
		const old = new Date(Date.now() - 40 * DAY_MS);
		fs.rmSync(path.join(dir, ".owner"));
		fs.utimesSync(dir, old, old);
		await sweepScratch(scratchRoot(cwd), {});
		expect(fs.existsSync(dir)).toBe(false);
	});

	it("keeps a folder whose transcript or report was written recently, though the folder itself is old", async () => {
		const root = tmp("octocode-scratch-");
		const active = scratchFolder(root, "general-active", 8, "transcript");
		const reported = scratchFolder(root, "general-reported", 8, "report");
		const idle = scratchFolder(root, "general-idle", 8);
		await sweepScratch(root, { OCTOCODE_CLEANUP_DAYS: "7" });
		expect(fs.existsSync(active)).toBe(true);
		expect(fs.existsSync(reported)).toBe(true);
		expect(fs.existsSync(idle)).toBe(false);
	});

	it("follows OCTOCODE_CLEANUP_DAYS: 0 keeps every folder, a longer period keeps an 8-day-old one", async () => {
		const root = tmp("octocode-scratch-");
		const old = scratchFolder(root, "general-old", 40);
		await sweepScratch(root, { OCTOCODE_CLEANUP_DAYS: "0" });
		expect(fs.existsSync(old)).toBe(true);
		const week = scratchFolder(root, "general-week", 8);
		await sweepScratch(root, { OCTOCODE_CLEANUP_DAYS: "10" });
		expect(fs.existsSync(week)).toBe(true);
		expect(fs.existsSync(old)).toBe(false);
	});

	it("keeps a folder as long as the session sweep keeps output by default (30 days)", async () => {
		const root = tmp("octocode-scratch-");
		const recent = scratchFolder(root, "general-recent", 8);
		const stale = scratchFolder(root, "general-stale", 31);
		await sweepScratch(root, {});
		expect(fs.existsSync(recent)).toBe(true);
		expect(fs.existsSync(stale)).toBe(false);
	});

	it("keeps a folder when a direct child or 1-level nested artifact subfolder was written recently", async () => {
		const root = tmp("octocode-scratch-");
		const nested = scratchFolder(root, "general-nested-artifact", 12);
		const artifacts = path.join(nested, "artifacts");
		fs.mkdirSync(artifacts, { recursive: true });
		const artifactFile = path.join(artifacts, "patch.diff");
		fs.writeFileSync(artifactFile, "diff\n");
		const old = new Date(Date.now() - 12 * DAY_MS);
		fs.utimesSync(nested, old, old);
		fs.utimesSync(artifacts, old, old);
		const now = new Date();
		fs.utimesSync(artifactFile, now, now);

		const direct = scratchFolder(root, "general-direct-file", 12);
		const extra = path.join(direct, "handoff.json");
		fs.writeFileSync(extra, "{}\n");
		fs.utimesSync(direct, old, old);
		fs.utimesSync(extra, now, now);

		const stale = scratchFolder(root, "general-stale-artifact", 12);
		await sweepScratch(root, { OCTOCODE_CLEANUP_DAYS: "7" });
		expect(fs.existsSync(nested)).toBe(true);
		expect(fs.existsSync(direct)).toBe(true);
		expect(fs.existsSync(stale)).toBe(false);
	});

	it("evicts oldest dead-owner scratch folders past MAX_SCRATCH_BYTES, sparing live owners and days=0", async () => {
		const cwd = tmp("octocode-scratch-cap-");
		const root = scratchRoot(cwd);
		fs.mkdirSync(root, { recursive: true });

		// Live owner: holds 400 MiB (sparse) and is older by mtime, yet must never be evicted.
		const live = agentScratch(cwd, "live-owner")!;
		const livePayload = path.join(live, "payload.bin");
		fs.writeFileSync(livePayload, "");
		fs.truncateSync(livePayload, 400 * 1024 * 1024);
		const tenDaysAgo = new Date(Date.now() - 10 * DAY_MS);
		fs.utimesSync(livePayload, tenDaysAgo, tenDaysAgo);
		fs.utimesSync(live, tenDaysAgo, tenDaysAgo);

		// Three recent dead-owner folders (within 30-day retention): 220 MiB each = 660 MiB > 512 MiB cap.
		const oldest = scratchFolder(root, "dead-oldest", 5);
		const middle = scratchFolder(root, "dead-middle", 3);
		const newest = scratchFolder(root, "dead-newest", 1);
		for (const [dir, days] of [
			[oldest, 5],
			[middle, 3],
			[newest, 1],
		] as const) {
			const blob = path.join(dir, "blob.bin");
			fs.writeFileSync(blob, "");
			fs.truncateSync(blob, 220 * 1024 * 1024);
			const at = new Date(Date.now() - days * DAY_MS);
			fs.utimesSync(blob, at, at);
			fs.utimesSync(dir, at, at);
		}
		expect(3 * 220 * 1024 * 1024).toBeGreaterThan(MAX_SCRATCH_BYTES);

		// days === 0 skips both age cleanup and byte-cap eviction.
		await sweepScratch(root, { OCTOCODE_CLEANUP_DAYS: "0" });
		expect(fs.existsSync(oldest)).toBe(true);

		// Default retention: evicts only `dead-oldest` (remaining dead bytes: 440 MiB <= 512 MiB) and keeps `live-owner`.
		await sweepScratch(root, {});
		expect(fs.existsSync(live)).toBe(true);
		expect(fs.existsSync(oldest)).toBe(false);
		expect(fs.existsSync(middle)).toBe(true);
		expect(fs.existsSync(newest)).toBe(true);
	});
});
