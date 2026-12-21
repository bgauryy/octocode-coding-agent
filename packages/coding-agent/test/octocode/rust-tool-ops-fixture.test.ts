/**
 * Writes `crates/octocode-core-policy/fixtures/tool-ops.json`, the tool names and operations the Rust permission
 * policy mirrors: the operations each tool's schema declares, the ones `permission/gate-lists.json` calls reads, and
 * the shell tool names. Rust replays every (tool, operation) through its read-only and plan-mode decisions. With
 * `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` the file is written; otherwise a file that differs fails.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import octocode from "../../src/octocode/index.ts";
import { SHELL_TOOLS } from "../../src/octocode/shared/shell-tools.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const FILE = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../../crates/octocode-core-policy/fixtures/tool-ops.json",
);
const LISTS = new URL("../../src/octocode/permission/gate-lists.json", import.meta.url);
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";
/** The tools whose operations the policy decides on. */
const OP_TOOLS = ["archive", "backlog", "backlogPlan", "configuration", "memory"];

let saved: NodeJS.ProcessEnv;
beforeEach(() => {
	saved = { ...process.env };
	process.env.OCTOCODE_HOME = tmp();
	for (const key of ["OCTOCODE_SUBAGENT", "OCTOCODE_BROWSER_VISIBLE", "OCTOCODE_READ_ONLY"]) delete process.env[key];
});
afterEach(() => {
	process.env = saved;
});

describe("tool-ops.json", () => {
	it("holds the operations each policy tool declares and which of them read", async () => {
		const fake = fakeHost();
		Object.assign(fake.api.session, { getName: () => undefined });
		await octocode(fake.api);
		const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
		Object.assign(ctx.ui, { onTerminalInput: () => () => undefined });
		await fake.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
		const readOps = JSON.parse(readFileSync(LISTS, "utf8")).planMode.readOps as Record<string, string[]>;
		const tools: Record<string, { ops: string[]; reads: string[] }> = {};
		for (const name of OP_TOOLS) {
			const tool = fake.api.tools.getAll().find((candidate: { name: string }) => candidate.name === name) as
				| { parameters: { properties: { op: { enum: string[] } } } }
				| undefined;
			expect(tool, name).toBeDefined();
			const ops = [...(tool?.parameters.properties.op.enum ?? [])].sort();
			const reads = readOps[name] ?? [];
			expect(
				reads.filter((op) => !ops.includes(op)),
				`${name} reads an operation its schema lacks`,
			).toEqual([]);
			tools[name] = { ops, reads };
		}
		const text = `${JSON.stringify({ shellTools: [...SHELL_TOOLS].sort(), tools }, null, "\t")}\n`;
		if (UPDATE) writeFileSync(FILE, text);
		else {
			expect(existsSync(FILE), "run with OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 to write the fixture").toBe(true);
			expect(readFileSync(FILE, "utf8")).toBe(text);
		}
	});
});
