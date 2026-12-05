/**
 * The binding to the Rust permission judge (`core/rust-core/gate-decide.ts`): every question fixture the contract ships
 * gets an answer that fits the contract, and a missing addon refuses the call instead of allowing it.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseGateAnswer, parseGateQuestion } from "@octocodeai/octocode-contracts/gate-question";
import { describe, expect, it } from "vitest";
import { gateDecide } from "../../src/core/rust-core/gate-decide.ts";
import { RustRuntimeMissingError } from "../../src/core/rust-core/napi-bridge.ts";

const DIR = new URL("../../../../crates/octocode-core-contracts/fixtures/gate/", import.meta.url).pathname;
const questions = readdirSync(DIR)
	.filter((name) => name.startsWith("question."))
	.flatMap((name) =>
		readFileSync(join(DIR, name), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as unknown),
	);

describe("gateDecide", () => {
	it("answers every contract question with an answer that fits the contract", () => {
		expect(questions.length).toBeGreaterThan(3);
		for (const raw of questions) {
			const parsed = parseGateQuestion(raw);
			if (!parsed.ok) throw new Error(parsed.error);
			const answer = gateDecide(parsed.question);
			expect(parseGateAnswer(answer).ok, JSON.stringify(answer)).toBe(true);
		}
	});

	it("never allows a call when the addon is missing: the error reaches the caller", () => {
		const question = parseGateQuestion(questions[0]);
		if (!question.ok) throw new Error(question.error);
		expect(() =>
			gateDecide(question.question, () => {
				throw new RustRuntimeMissingError();
			}),
		).toThrow(RustRuntimeMissingError);
	});

	it("refuses a question that does not fit its family instead of guessing", () => {
		expect(() =>
			gateDecide({
				family: "shell-mode",
				tool: "memory",
				input: { command: "ls" },
				facts: {
					mode: "full",
					grants: [],
					cwd: "/work",
					home: "/home/me",
					commandSandbox: false,
					octocodeHome: "/home/me/.octocode/octocodecode",
					stores: { homes: [], always: [], scratch: [] },
					memory: { globalFile: "/g/MEMORY.md", workspaceFile: "/w/MEMORY.md", workspaceRoot: "/w", subagent: false },
					sourceTargets: [],
					broadAllowance: false,
					envNames: [],
					cdPath: false,
				},
			}),
		).toThrow();
	});
});
