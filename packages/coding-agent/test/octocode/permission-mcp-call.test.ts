import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { gateDecide } from "../../src/core/rust-core/gate-decide.ts";
import { browserEscalations, mcpCallQuestion } from "../../src/octocode/permission/browser-escalation.ts";
import { setMcpReadOnlyTools } from "../../src/octocode/permission/mcp-reads.ts";

// The MCP and browser classification the TypeScript rule gave before it moved to Rust
// (`crates/octocode-core-policy/fixtures/mcp-calls.json`): the host's facts, Rust's answer and the host's wording of it
// must give the same class and the same dialog lines.
const FIXTURE = path.resolve(__dirname, "../../../../crates/octocode-core-policy/fixtures/mcp-calls.json");

interface Recorded {
	question: { tool: string; input: Record<string, unknown>; facts: { cwd: string; destructiveHint: boolean } };
	recorded: { action: string; control: string[]; cookies: string[]; outside: string[] };
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-call-")));
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
	setMcpReadOnlyTools(() => new Set());
});

it("answers every recorded MCP call as the TypeScript rule did", () => {
	fs.mkdirSync(path.join(root, "work/.git"), { recursive: true });
	fs.mkdirSync(path.join(root, "work/sub"), { recursive: true });
	fs.mkdirSync(path.join(root, "nows/sub"), { recursive: true });
	fs.writeFileSync(path.join(root, "work/sub/in.txt"), "x");
	fs.writeFileSync(path.join(root, "out.txt"), "x");
	fs.symlinkSync(path.join(root, "out.txt"), path.join(root, "work/link.txt"));
	setMcpReadOnlyTools(() => new Set(["mcp__docs__read"]));
	const cases = JSON.parse(fs.readFileSync(FIXTURE, "utf8").replaceAll("{ROOT}", root)) as Recorded[];
	expect(cases.length).toBeGreaterThan(20);
	for (const { question, recorded } of cases) {
		const { tool, input, facts } = question;
		// The host builds the same question from the call alone.
		expect(mcpCallQuestion(tool, input, facts.cwd, facts.destructiveHint)).toEqual(question);
		const { action, ...lines } = recorded;
		expect(gateDecide(question as never).params?.action, `${tool} ${JSON.stringify(input)}`).toBe(action);
		expect(browserEscalations(tool, input, facts.cwd), `${tool} ${JSON.stringify(input)}`).toEqual(lines);
	}
});
