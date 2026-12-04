import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { type HostAnswer, type SandboxPrompts, SrtCommandSandbox } from "../../src/octocode/permission/sandbox/srt.ts";
import { tmp } from "./helpers.ts";

/**
 * A parent's sandbox and a hosted child's in one process, over a fake library (there is one per process, with one ask
 * callback): each sandbox answers for its own commands, keeps its own session's pins, and the library stops only when
 * no sandbox is left.
 */
const fake = vi.hoisted(() => {
	type Ask = (target: { host: string; port: number | undefined }) => Promise<unknown>;
	type Config = { network: Record<string, unknown> & { allowedDomains: string[] } };
	const state = { starts: [] as Array<{ ask: Ask }>, config: undefined as Config | undefined, resets: 0 };
	const store = {
		getViolationsForCommand: () => [],
		subscribe: (listener: (violations: unknown[]) => void) => (listener([]), () => undefined),
		getCount: () => 0,
		getTotalCount: () => 0,
	};
	const SandboxManager = {
		checkDependencies: () => ({ errors: [], warnings: [] }),
		initialize: async (config: Config, ask: Ask) => {
			state.config = config;
			state.starts.push({ ask });
		},
		getConfig: () => state.config,
		updateConfig: (next: Config) => {
			state.config = next;
		},
		wrapWithSandboxArgv: async (command: string, shell: string) => ({ argv: [shell, "-c", command], env: {} }),
		registerCommandNetworkLists: () => undefined,
		unregisterCommandNetworkLists: () => undefined,
		cleanupAfterCommand: () => undefined,
		getSandboxViolationStore: () => store,
		reset: async () => {
			state.resets += 1;
			state.config = undefined;
		},
	};
	return { state, module: { SandboxManager } };
});
vi.mock("@octocodeai/octocode-sandbox-runtime", () => fake.module);

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeAll(() => Object.defineProperty(process, "platform", { ...platform, value: "darwin" }));
afterAll(() => Object.defineProperty(process, "platform", platform));

const launches: Array<{ release(): void }> = [];
const sandboxes: SrtCommandSandbox[] = [];
afterEach(async () => {
	for (const launch of launches.splice(0)) launch.release();
	await Promise.all(sandboxes.splice(0).map((each) => each.close()));
	await new SrtCommandSandbox(() => undefined).close();
});

const policy = (cwd: string) => ({ allowWrite: [cwd], denyWrite: [], denyRead: [] });

function prompts(answer: HostAnswer) {
	const asked: Array<{ host: string; commands: string[] }> = [];
	const own: SandboxPrompts & { asked: typeof asked } = {
		asked,
		host: async ({ host, commands }) => (asked.push({ host, commands }), answer),
		unavailable: async () => false,
		weaker: async () => true,
	};
	return own;
}

function sandboxWith(answer: HostAnswer) {
	const asks = prompts(answer);
	const sandbox = new SrtCommandSandbox(policy, { prompts: asks });
	sandboxes.push(sandbox);
	return {
		asks,
		sandbox,
		async run(command: string) {
			const launch = await sandbox.wrap({ shell: "/bin/sh", shellArgs: ["-c"], viaStdin: false, command, cwd: tmp() });
			if (launch) launches.push(launch);
			return launch;
		},
	};
}

const ask = (host: string, port = 443) => fake.state.starts.at(-1)!.ask({ host, port });
const allowed = () => fake.state.config?.network.allowedDomains;
const deny: HostAnswer = { allow: false, reason: "no" };
const PRIVATE_SESSION: HostAnswer = { allow: true, scope: "session", addresses: ["10.0.0.5"] };

describe("network questions with a parent's sandbox and a hosted child's in one process", () => {
	it("go to the parent when only the parent's command runs, though the child's sandbox was built later", async () => {
		const parent = sandboxWith({ allow: true, scope: "once" });
		const child = sandboxWith(deny);
		await parent.run("parent-cmd");
		expect(await ask("example.test")).toBe(true);
		expect(parent.asks.asked).toEqual([{ host: "example.test", commands: ["parent-cmd"] }]);
		expect(child.asks.asked).toEqual([]);
	});

	it("go to the child alone when only its command runs, with only its commands named", async () => {
		const parent = sandboxWith(deny);
		const child = sandboxWith({ allow: true, scope: "once" });
		await parent.run("idle-parent-is-not-running-anything").then((launch) => launch?.release());
		await child.run("child-cmd");
		expect(await ask("example.test")).toBe(true);
		expect(child.asks.asked).toEqual([{ host: "example.test", commands: ["child-cmd"] }]);
		expect(parent.asks.asked).toEqual([]);
	});

	it("go to both when both run, as the library does not say which connects, and allow only if both allow", async () => {
		const parent = sandboxWith({ allow: true, scope: "once" });
		const child = sandboxWith(deny);
		await parent.run("parent-cmd");
		await child.run("child-cmd");
		expect(await ask("example.test")).toEqual({ allow: false, reason: "no" });
		expect(parent.asks.asked.every((each) => each.commands.join() === "parent-cmd")).toBe(true);
		expect(child.asks.asked).toEqual([{ host: "example.test", commands: ["child-cmd"] }]);
	});

	it("never go to a child's closed prompts afterwards", async () => {
		const parent = sandboxWith({ allow: true, scope: "once" });
		const child = sandboxWith(deny);
		await parent.run("parent-cmd");
		const launch = await child.run("child-cmd");
		launch?.release();
		await child.sandbox.close();
		expect(await ask("example.test")).toBe(true);
		expect(child.asks.asked).toEqual([]);
	});

	it("skip a closed child whose command is still running, and go to the open parent", async () => {
		const parent = sandboxWith({ allow: true, scope: "once" });
		const child = sandboxWith(deny);
		await parent.run("parent-cmd");
		await child.run("child-cmd");
		await child.sandbox.close();
		expect(await ask("example.test")).toBe(true);
		expect(child.asks.asked).toEqual([]);
		expect(parent.asks.asked).toEqual([{ host: "example.test", commands: ["parent-cmd"] }]);
	});

	it("are refused with no session to answer when only a closed child's command runs", async () => {
		const child = sandboxWith({ allow: true, scope: "once" });
		await child.run("child-cmd");
		await child.sandbox.close();
		const reply = await ask("example.test");
		expect(reply).not.toBe(true);
		expect(child.asks.asked).toEqual([]);
	});

	it("are refused when an open parent runs nothing and only a closed child's command runs", async () => {
		const parent = sandboxWith({ allow: true, scope: "once" });
		const child = sandboxWith({ allow: true, scope: "once" });
		await child.run("child-cmd");
		await child.sandbox.close();
		const reply = await ask("example.test");
		expect(reply).not.toBe(true);
		expect(parent.asks.asked).toEqual([]);
		expect(child.asks.asked).toEqual([]);
	});

	it("a parent refusal blocks the child's pin when both run", async () => {
		const parent = sandboxWith(deny);
		const child = sandboxWith({ allow: true, scope: "once", addresses: ["10.0.0.7"] });
		await parent.run("parent-cmd");
		await child.run("child-cmd");
		// Both are asked; the parent refuses, so nothing is pinned for anyone.
		expect(await ask("intranet.test", 80)).toEqual({ allow: false, reason: "no" });
		expect(allowed()).toEqual([]);
	});

	it("a child's pin is not given to the parent's commands: the parent is asked about its own", async () => {
		const parent = sandboxWith({ allow: true, scope: "once" });
		const child = sandboxWith({ allow: true, scope: "once", addresses: ["10.0.0.7"] });
		await parent.run("parent-cmd");
		await child.run("child-cmd");
		expect(await ask("intranet.test", 80)).toBe(true);
		expect(parent.asks.asked).toEqual([{ host: "intranet.test", commands: ["parent-cmd"] }]);
		expect(child.asks.asked).toEqual([{ host: "intranet.test", commands: ["child-cmd"] }]);
		// A later question about the same host is asked again: the once-allow was not carried to the parent.
		await ask("intranet.test", 80);
		expect(parent.asks.asked).toHaveLength(2);
	});
});

describe("a parent session's pins", () => {
	it("survive a hosted child's sandbox starting and closing, and go with the parent's session", async () => {
		const parent = sandboxWith(PRIVATE_SESSION);
		await parent.run("parent-cmd");
		expect(await ask("intranet.test", 8080)).toBe(true);
		expect(allowed()).toEqual(["10.0.0.5:8080"]);
		const child = sandboxWith(deny);
		await (await child.run("child-cmd"))?.release();
		expect(allowed()).toEqual(["10.0.0.5:8080"]);
		await child.sandbox.close();
		expect(allowed()).toEqual(["10.0.0.5:8080"]);
		for (const launch of launches.splice(0)) launch.release();
		await parent.sandbox.close();
		expect(allowed() ?? []).toEqual([]);
	});

	it("are not set by the child's own session answers on the parent's account", async () => {
		const parent = sandboxWith(deny);
		const child = sandboxWith(PRIVATE_SESSION);
		await parent.run("idle").then((launch) => launch?.release());
		await child.run("child-cmd");
		expect(await ask("intranet.test", 8080)).toBe(true);
		expect(allowed()).toEqual(["10.0.0.5:8080"]);
		for (const launch of launches.splice(0)) launch.release();
		await child.sandbox.close();
		expect(allowed() ?? []).toEqual([]);
	});
});

describe("the library with a parent's sandbox and a hosted child's", () => {
	it("keeps running when the child's sandbox closes, and stops when the last one does", async () => {
		const parent = sandboxWith(deny);
		const child = sandboxWith(deny);
		await parent.run("idle").then((launch) => launch?.release());
		await (await child.run("child-cmd"))?.release();
		const { resets } = fake.state;
		const starts = fake.state.starts.length;
		await child.sandbox.close();
		expect(fake.state.resets).toBe(resets);
		expect(fake.state.config).toBeDefined();
		await parent.run("again");
		expect(fake.state.starts).toHaveLength(starts);
		await parent.sandbox.close();
		expect(fake.state.resets).toBe(resets);
		for (const launch of launches.splice(0)) launch.release();
		await vi.waitFor(() => expect(fake.state.resets).toBe(resets + 1));
	});
});
