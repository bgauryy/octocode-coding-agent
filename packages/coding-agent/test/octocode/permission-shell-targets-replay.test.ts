/**
 * The places a shell call reads and writes, decided by Rust through the product path (`ask/shell-targets.ts` asks the Rust
 * addon). `crates/octocode-core-policy/fixtures/shell-targets.json` holds what the TypeScript check answered before Rust
 * took this over: the source policy's targets with its verdicts and broad allowance, a command, a mode, and the refusal
 * or the reason, classes and dialog lines the call gained. Nothing here rewrites those answers; every case must come out
 * the same. With `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` each case's `question` (what the host sends Rust, which the
 * Rust replay reads) is written again.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { shellTargets } from "../../src/octocode/permission/ask/shell-targets.ts";
import type { PermissionMode } from "../../src/octocode/permission/mode.ts";
import { shellModeQuestion } from "../../src/octocode/permission/shell-mode.ts";

const FIXTURE = path.join(__dirname, "../../../../crates/octocode-core-policy/fixtures/shell-targets.json");
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";

interface Target {
	kind: "read" | "write";
	raw: string;
	path?: string;
	uncertain?: string;
	allowed: boolean;
	position: number;
}
interface Recorded {
	input: { cwd: string; command: string; targets: Target[]; broad: boolean; mode: PermissionMode };
	recorded:
		| { refusal: string }
		| { reasons: string[]; reason: string; also: string[]; what: string[]; classes: string[] };
	question?: unknown;
}

let root = "";
const rooted = (text: string): string => text.replaceAll("{ROOT}", root);

/** The folders the answers were recorded in: a workspace with a hard link out of it and a link to its parent, a home of its own. */
beforeAll(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shell-targets-")));
	const home = path.join(root, "home");
	vi.stubEnv("HOME", home);
	vi.stubEnv("USERPROFILE", home);
	for (const name of [
		"OCTOCODE_HOME",
		"OCTOCODE_CODING_AGENT_DIR",
		"CODEX_HOME",
		"CLAUDE_CONFIG_DIR",
		"XDG_DATA_HOME",
		"OCTOCODE_AGENT_SCRATCH",
		"CDPATH",
	])
		vi.stubEnv(name, undefined);
	for (const dir of ["home/.octocode/octocodecode", "work/.git/hooks", "work/sub", "work/.octocode/agent", "nows"])
		fs.mkdirSync(path.join(root, dir), { recursive: true });
	fs.writeFileSync(path.join(root, "work/sub/in.txt"), "x");
	fs.writeFileSync(path.join(root, "out.txt"), "x");
	fs.linkSync(path.join(root, "out.txt"), path.join(root, "work/hl"));
	fs.symlinkSync(root, path.join(root, "work/up"));
});

afterAll(() => {
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

it("answers every recorded shell call as the TypeScript check did", () => {
	const cases = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as Recorded[];
	expect(cases.length).toBeGreaterThan(700);
	const differ: string[] = [];
	for (const one of cases) {
		const cwd = path.join(root, one.input.cwd);
		const shellTargetsOf = one.input.targets.map((target) => ({
			...target,
			raw: rooted(target.raw),
			...(target.path === undefined ? {} : { path: rooted(target.path) }),
		}));
		const source = { decision: "none" as const, shellTargets: shellTargetsOf, shellBroadAllowance: one.input.broad };
		const invocation = { toolName: "bash", input: { command: one.input.command } };
		const found = shellTargets({ action: "shell", title: "Run?", what: ["cmd"] } as never, {
			source,
			invocation: invocation as never,
			cwd,
			mode: one.input.mode,
		});
		const request = found.request as unknown as {
			reasons?: string[];
			reason?: string;
			also?: string[];
			what: string[];
		};
		const got = found.refusal
			? { refusal: found.refusal }
			: {
					reasons: request.reasons ?? [],
					reason: request.reason ?? "",
					also: request.also ?? [],
					what: request.what.slice(1),
					classes: [...found.classes],
				};
		const expected = JSON.parse(rooted(JSON.stringify(one.recorded))) as unknown;
		if (JSON.stringify(got) !== JSON.stringify(expected))
			differ.push(`${JSON.stringify(one.input)}\n  got ${JSON.stringify(got)}\n  recorded ${JSON.stringify(expected)}`);
		if (UPDATE) {
			const question = shellModeQuestion(invocation, cwd, one.input.mode, source);
			// The fixture does not carry this machine's environment: only names no recorded command assigns.
			if (question) question.facts.envNames = ["HOME", "PATH"];
			one.question = JSON.parse(JSON.stringify(question).replaceAll(root, "{ROOT}"));
		}
	}
	if (UPDATE) fs.writeFileSync(FIXTURE, `${JSON.stringify(cases, null, "\t")}\n`);
	expect(differ, differ.slice(0, 5).join("\n")).toEqual([]);
	if (!UPDATE)
		expect(
			cases.every((one) => one.question !== undefined),
			"run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1",
		).toBe(true);
});
