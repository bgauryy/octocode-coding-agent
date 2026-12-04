import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Api, Model } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { isPoolEligibleRun, SubagentRouter } from "../../src/octocode/subagents/executor.ts";
import { childRunInputs } from "../../src/octocode/subagents/pool/run-limits.ts";
import type { SubagentExecutor } from "../../src/octocode/subagents/pool/rust-pool-types.ts";
import type { SubagentOutcome } from "../../src/octocode/subagents/process/outcome.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import type { AgentProfile } from "../../src/octocode/subagents/profiles.ts";

const STANDARD_CLI = { command: process.execPath, prefix: [path.resolve(process.cwd(), "src/cli.ts")] };
const USAGE = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 };
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

// A general implementer: write-capable, in the shared checkout, not lean, not read-only, not isolated.
const IMPLEMENTER: AgentProfile = { name: "implementer", description: "writes code", prompt: "Implement." };
const BROWSER: AgentProfile = { ...IMPLEMENTER, name: "browser", headless: false };

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const tmp = (): string => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "octo-host-elig-"));
	dirs.push(dir);
	return dir;
};

const makeRun = (overrides: Partial<ChildRun> = {}): ChildRun => ({
	task: "work",
	args: [],
	cwd: tmp(),
	profile: IMPLEMENTER,
	identity: { id: "elig-1", scratch: tmp() },
	onProgress: () => undefined,
	...overrides,
});

describe("which runs the pool takes", () => {
	it("takes a general implementer child (any profile)", () => {
		expect(isPoolEligibleRun(makeRun(), STANDARD_CLI)).toBe(true);
	});

	it("takes a hooked child", () => {
		for (const hooks of ["decisions", "all"] as const) {
			const run = makeRun({ identity: { id: "h", scratch: tmp(), hooks } });
			expect(isPoolEligibleRun(run, STANDARD_CLI)).toBe(true);
		}
	});

	it("takes a child in any permission mode", () => {
		for (const mode of ["manual", "workspace", "bypass", "full"] as const) {
			const run = makeRun({ identity: { id: "m", scratch: tmp(), permission: { mode, grants: [] } } });
			expect(isPoolEligibleRun(run, STANDARD_CLI)).toBe(true);
		}
	});

	it("takes a child with its own MCP servers", () => {
		const servers = { echo: { command: "node", args: ["server.mjs"] } };
		const run = makeRun({
			identity: { id: "s", scratch: tmp(), mcpServers: servers, mcpNamed: ["echo"], mcpOnly: ["echo"] },
		});
		expect(isPoolEligibleRun(run, STANDARD_CLI)).toBe(true);
	});

	it("takes a team child that takes messages: its run host joins the team and delivers the mail", () => {
		expect(
			isPoolEligibleRun(
				makeRun({ identity: { id: "t", scratch: tmp(), parentId: "lead", parentWaits: false } }),
				STANDARD_CLI,
			),
		).toBe(true);
	});

	it("still leaves browser and desktop children, and scripted stand-ins, to a process", () => {
		expect(isPoolEligibleRun(makeRun({ profile: BROWSER }), STANDARD_CLI)).toBe(false);
		expect(
			isPoolEligibleRun(makeRun({ identity: { id: "d", scratch: tmp(), desktopApps: ["Notes"] } }), STANDARD_CLI),
		).toBe(false);
		expect(
			isPoolEligibleRun(
				makeRun({ identity: { id: "w", scratch: tmp(), parentId: "lead", parentWaits: true } }),
				STANDARD_CLI,
			),
		).toBe(true);
		// A scripted stand-in for the CLI stays a process in every engine.
		expect(isPoolEligibleRun(makeRun(), { command: process.execPath, prefix: ["/tmp/stand-in"] })).toBe(false);
	});

	it("leaves a child that relays its dialogs to a parent it has no session of to a process", () => {
		const run = makeRun({ identity: { id: "r", scratch: tmp(), relay: true } });
		expect(isPoolEligibleRun(run, STANDARD_CLI)).toBe(false);
	});
});

function stub(kind: SubagentExecutor["kind"]): SubagentExecutor & { calls: number } {
	return {
		kind,
		calls: 0,
		available: () => true,
		async execute(): Promise<SubagentOutcome> {
			this.calls += 1;
			return { text: `handled-by-${kind}`, outcome: "done", usage: { ...USAGE, cost: ZERO_COST } };
		},
	};
}

describe("routing to the pool", () => {
	it("sends an implementer to the pool in auto mode, and the lane probe agrees", () => {
		const router = new SubagentRouter({
			mode: "auto",
			env: {},
			rustPool: stub("rust-pool"),
			processExecutor: stub("process"),
		});
		expect(router.select(makeRun(), STANDARD_CLI).kind).toBe("rust-pool");
		expect(router.willDispatchToPool(IMPLEMENTER, {}, STANDARD_CLI)).toBe(true);
		expect(router.willDispatchToPool(IMPLEMENTER, { relay: true }, STANDARD_CLI)).toBe(true);
		expect(router.willDispatchToPool(BROWSER, {}, STANDARD_CLI)).toBe(false);
		expect(router.willDispatchToPool(IMPLEMENTER, { apps: ["Notes"] }, STANDARD_CLI)).toBe(false);
	});

	it("the `process` engine keeps every child out of the pool", () => {
		const router = new SubagentRouter({
			mode: "process",
			env: {},
			rustPool: stub("rust-pool"),
			processExecutor: stub("process"),
		});
		expect(router.select(makeRun(), STANDARD_CLI).kind).toBe("process");
		expect(router.willDispatchToPool(IMPLEMENTER, {}, STANDARD_CLI)).toBe(false);
	});

	it("takes any model of the catalog: the run host's session sends the requests", () => {
		const model = {
			id: "m",
			api: "bedrock-converse-stream",
			provider: "bedrock",
			contextWindow: 1000,
		} as unknown as Model<Api>;
		const router = new SubagentRouter({ env: {}, rustPool: stub("rust-pool"), processExecutor: stub("process") });
		expect(router.select(makeRun({ model }), STANDARD_CLI).kind).toBe("rust-pool");
	});

	it("the router and the lane probe agree for every run the predicate can tell apart", () => {
		const router = new SubagentRouter({
			mode: "auto",
			env: {},
			rustPool: stub("rust-pool"),
			processExecutor: stub("process"),
		});
		const cases: Array<{ profile: AgentProfile; apps?: readonly string[]; relay?: boolean }> = [
			{ profile: IMPLEMENTER },
			{ profile: IMPLEMENTER, relay: true },
			{ profile: IMPLEMENTER, apps: ["Notes"] },
			{ profile: BROWSER },
			{ profile: { ...IMPLEMENTER, permissions: ["desktop.control"] } },
		];
		for (const { profile, apps, relay } of cases) {
			const run = makeRun({
				profile,
				host: {} as never,
				identity: { id: "agree", scratch: tmp(), ...(apps ? { desktopApps: apps } : {}), ...(relay ? { relay } : {}) },
			});
			const routed = router.select(run, STANDARD_CLI).kind === "rust-pool";
			expect(router.willDispatchToPool(profile, { apps, relay }, STANDARD_CLI)).toBe(routed);
		}
	});

	it("a pool that cannot run a child it was sent fails the call instead of rerunning it as a process", async () => {
		const rust = stub("rust-pool");
		rust.execute = async () => {
			throw new Error("the run host could not start");
		};
		const proc = stub("process");
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });
		await expect(router.execute(makeRun())).rejects.toThrow("could not start");
		expect(proc.calls).toBe(0);
	});

	it("any other failure of the pool reaches the caller instead of running the child twice", async () => {
		const rust = stub("rust-pool");
		rust.execute = async () => {
			throw new Error("pool crashed");
		};
		const proc = stub("process");
		const router = new SubagentRouter({ mode: "auto", env: {}, rustPool: rust, processExecutor: proc });
		await expect(router.execute(makeRun())).rejects.toThrow("pool crashed");
		expect(proc.calls).toBe(0);
	});
});

describe("a model the old direct request could not serve is served through the run host", () => {
	const model = {
		id: "gpt-x",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "https://api.openai.com/v1",
		contextWindow: 100_000,
		maxTokens: 4096,
		reasoning: true,
		compat: { maxTokensField: "max_completion_tokens" },
	} as unknown as Model<Api>;

	it("a thinking model with max_completion_tokens gets limits and a url-less endpoint that names it, with no credential", () => {
		const run = makeRun({ model, args: ["--model", "openai/gpt-x:high"] });
		const inputs = childRunInputs(run, model);
		expect(inputs).toMatchObject({ endpoint: { model: "gpt-x", provider: "openai" } });
		expect(inputs.endpoint.headers).toBeUndefined();
	});

	it("a model with an api the endpoint cannot spell is named as a chat endpoint; the host's model ref keeps the real api", () => {
		const bedrock = { ...model, api: "bedrock-converse-stream", provider: "bedrock" } as unknown as Model<Api>;
		expect(childRunInputs(makeRun(), bedrock).endpoint).toMatchObject({
			api: "openai-completions",
			provider: "bedrock",
		});
		const google = { ...model, api: "google-generative-ai", provider: "google" } as unknown as Model<Api>;
		expect(childRunInputs(makeRun(), google).endpoint.api).toBe("google-gemini");
	});
});
