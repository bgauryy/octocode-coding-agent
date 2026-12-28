import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import { describe, expect, it } from "vitest";
import { BASH_READER, FileGuard, lostAnchor, mcpReader } from "../../src/octocode/files/tool/guard.ts";
import { GUARD_SCENARIOS, type GuardStep } from "./file-guard-scenarios.ts";

/**
 * The file guard's decisions, replayed from one fixture through the TypeScript binding (`files/tool/guard.ts`) and in
 * Rust (`octocode-core-tools` `guard_parity`): each scenario's steps and what each asking step answered. The answers
 * were written by the guard TypeScript ran before the guard moved to Rust; they are the contract, so they are not
 * regenerated. Only an intended contract change edits them: a delete of a file the context does not show is `unread`.
 */
const FIXTURE = path.resolve(import.meta.dirname, "../../../../crates/octocode-core-tools/fixtures/file-guard.json");

function run(steps: readonly GuardStep[]): unknown[] {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "guard-parity-")));
	const at = (file: string) => path.join(dir, file);
	const guard = new FileGuard();
	const answers: unknown[] = [];
	try {
		for (const step of steps) {
			switch (step.op) {
				case "write":
					fs.mkdirSync(path.dirname(at(step.path)), { recursive: true });
					fs.writeFileSync(at(step.path), step.base64 ? Buffer.from(step.content, "base64") : step.content);
					fs.chmodSync(at(step.path), 0o644);
					break;
				case "rm":
					fs.rmSync(at(step.path), { recursive: true });
					break;
				case "mkdir":
					fs.mkdirSync(at(step.path), { recursive: true });
					break;
				case "symlink":
					fs.symlinkSync(at(step.target), at(step.path));
					break;
				case "mtime":
					fs.utimesSync(at(step.path), step.seconds, step.seconds);
					break;
				case "reader":
					guard.reader = step.mcp ? mcpReader(step.mcp) : BASH_READER;
					break;
				case "modifiedBy":
					guard.modifiedBy = step.text === undefined ? undefined : () => step.text;
					break;
				case "record":
					guard.record(
						at(step.path),
						step.known,
						step.partial,
						step.lines ? [step.lines[0], step.lines[1] ?? Infinity] : undefined,
					);
					break;
				case "edited":
					guard.edited(
						at(step.path),
						step.known,
						step.lineDelta,
						step.link && Buffer.from(step.link.before),
						step.link?.after,
					);
					break;
				case "stale":
					guard.stale(at(step.path));
					break;
				case "forget":
					guard.forget(at(step.path));
					break;
				case "restore":
					guard.restore(
						step.entries.map((entry) => ({
							file: at(entry.path),
							at: entry.at,
							...(entry.partial ? { partial: true } : {}),
							...(entry.lines ? { lines: entry.lines.map(([from, to]) => [from, to ?? Infinity] as const) } : {}),
						})),
					);
					break;
				case "inspect": {
					const got = guard.inspect(at(step.path), step.mode, step.path);
					answers.push({
						refusal: got.refusal ?? null,
						exists: got.current !== undefined,
						fileMode: got.current?.mode ?? null,
						expected: got.expected ?? null,
						lines: got.lines?.map(([from, to]) => [from, Number.isFinite(to) ? to : null]) ?? null,
						stale: got.stale === true,
						unread: got.unread === true,
						by: got.by ?? null,
					});
					break;
				}
				case "check":
					answers.push(guard.check(at(step.path), step.mode, step.path) ?? null);
					break;
				case "wholeReadDigest":
					answers.push(guard.wholeReadDigest(at(step.path)) ?? null);
					break;
				case "ownLine":
					answers.push(guard.ownLine(at(step.path), sha256(step.of), step.line) ?? null);
					break;
				case "lostAnchor":
					answers.push(lostAnchor(step.display, step.edits, step.content, guard.reader, step.by, step.unread) ?? null);
					break;
			}
		}
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
	return answers;
}

describe("file guard parity fixture", () => {
	it("answers as crates/octocode-core-tools/fixtures/file-guard.json records", () => {
		const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as { steps: GuardStep[] }[];
		expect(fixture.map(({ steps }) => steps)).toEqual(GUARD_SCENARIOS.map(({ steps }) => steps));
		const produced = fixture.map((scenario) => ({ ...scenario, answers: run(scenario.steps) }));
		expect(produced).toEqual(fixture);
	});
});
