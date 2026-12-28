import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	createFauxCore,
	fauxAssistantMessage,
	fauxToolCall,
	getCurrentSystemPrompt,
	getCurrentTools,
	type TranscriptContext,
} from "@octocodeai/octocode-ai";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as NativeConfig from "../../src/config.ts";
import type { FeatureRegister } from "../../src/core/features/index.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createTestSession, endTestSession } from "../helpers/session.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { harnessToggles } from "./e2e-helpers/harness-toggles.ts";
import { STALL_ENTRY, STALL_MS } from "../../src/octocode/profiler/stalls.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { TEAM_ENTRY } from "../../src/octocode/team/session/rejoin.ts";
import { RECENT_TOOLS_ENTRY } from "../../../mcp/src/recent-session.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { nativeCall } from "./e2e-calls.ts";
import { resetOctocodeEnv, tmp } from "./helpers.ts";
import { testFeatures } from "../helpers/features.ts";
import { nativeFeatureSet } from "../helpers/native-features.ts";

/** Feature checks through the SDK defaults with a scripted model and isolated configuration. */
const HERE = path.dirname(fileURLToPath(import.meta.url));

const savedEnv = { ...process.env };
const savedArgv = process.argv[1];
const root = fs.realpathSync(tmp("octocode-features-"));
const cwd = path.join(root, "project");
const home = path.join(root, "home");
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

interface Turn {
	tools: string[];
	/** The `skill` tool's description, which lists every enabled skill. */
	skillCatalog: string;
	context: string;
	results: Array<{ toolName: string; isError: boolean; text: string }>;
}

function snapshot(context: TranscriptContext): Turn {
	const results: Turn["results"] = [];
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index] as {
			role: string;
			toolName?: string;
			isError?: boolean;
			content?: unknown;
		};
		if (message.role === "system") continue;
		if (message.role !== "toolResult") break;
		const text = Array.isArray(message.content)
			? message.content.map((part: { text?: string }) => part.text ?? "").join("")
			: "";
		results.unshift({ toolName: String(message.toolName), isError: message.isError === true, text });
	}
	return {
		tools: getCurrentTools(context.messages).map((tool) => tool.name),
		skillCatalog: getCurrentTools(context.messages).find((tool) => tool.name === "skill")?.description ?? "",
		context: `${getCurrentSystemPrompt(context.messages)}\n${JSON.stringify(context.messages)}`,
		results,
	};
}

const calls =
	(...toolCalls: ReturnType<typeof fauxToolCall>[]) =>
	() =>
		fauxAssistantMessage(toolCalls, { stopReason: "toolUse" });
/** A call of the agent family: `agent` starts a task; `coordinate` and `sendMessage` are tools of their own. */
const AGENT_TOOLS = { task: "agent", coordinate: "coordinate", message: "sendMessage" } as const;
const agentCall = (kind: keyof typeof AGENT_TOOLS, fields: Parameters<typeof fauxToolCall>[1]) =>
	nativeCall(AGENT_TOOLS[kind], fields);
const say = (text: string) => () => fauxAssistantMessage(text);
type Reply = () => ReturnType<typeof fauxAssistantMessage>;

let session: Awaited<ReturnType<typeof createTestSession>>["session"];
let services: Awaited<ReturnType<typeof createTestSession>>["services"];
let faux: ReturnType<typeof createFauxCore>;
const turns: Turn[] = [];
/** A run started and Octocode has not emitted its `agent_settled` yet: a prompt sent now is deferred until the run settles, and may never reach the model. */
let unsettled = false;
const ui = fakeCtx({ cwd: root }).ui;

/**
 * Waits until no turn runs or settles. A turn started earlier (a delivered team message or a background report wakes
 * one, and a reload can start another) makes `prompt` throw "Agent is already processing" while it runs, and Octocode defers
 * a prompt or command sent while it settles (`isStreaming` is already false then).
 */
const settled = () => vi.waitFor(() => expect(session.isStreaming || unsettled).toBe(false), { timeout: 10_000 });

async function run(prompt: string, replies: Reply[]): Promise<Turn[]> {
	const start = turns.length;
	await settled();
	faux.setResponses(
		replies.map((reply) => (context: TranscriptContext) => {
			turns.push(snapshot(context));
			return reply();
		}),
	);
	await session.prompt(prompt);
	return turns.slice(start);
}

const note = (pattern: RegExp) => ui.notes.find((entry) => pattern.test(entry.message))?.message;

beforeAll(async () => {
	fs.mkdirSync(cwd, { recursive: true });
	fs.mkdirSync(path.join(home, ".claude", "skills", "demo-skill"), { recursive: true });
	fs.writeFileSync(
		path.join(home, ".claude", "skills", "demo-skill", "SKILL.md"),
		"---\nname: demo-skill\ndescription: Demo skill picked up from ~/.claude/skills.\n---\nBody.\n",
	);
	// Claude Code hooks: PreToolUse blocks bash mentioning "forbidden", PostToolUse annotates, SessionStart adds context.
	const hook = path.join(home, "hook.cjs");
	fs.writeFileSync(
		hook,
		`let input = ''; process.stdin.on('data', (c) => (input += c)).on('end', () => {
      const event = JSON.parse(input);
      if (event.hook_event_name === 'SessionStart') return console.log('hook says: project uses tabs');
      if (event.hook_event_name === 'PostToolUse') return console.log(JSON.stringify({ hookSpecificOutput: { additionalContext: 'post hook saw ' + event.tool_name } }));
      if (JSON.stringify(event.tool_input).includes('forbidden')) { console.error('no forbidden words'); process.exit(2); }
    });`,
	);
	const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(hook)}`;
	const entry = (matcher: string) => [{ matcher, hooks: [{ type: "command", command }] }];
	fs.writeFileSync(
		path.join(home, ".claude", "settings.json"),
		JSON.stringify({
			hooks: { PreToolUse: entry("Bash"), PostToolUse: entry("Bash"), SessionStart: entry("startup") },
		}),
	);
	// An Octocode-protected resource, so Octocode resolves project trust without /trust.
	fs.mkdirSync(path.join(cwd, ".octocode"), { recursive: true });
	fs.writeFileSync(path.join(cwd, ".octocode", "settings.json"), "{}");
	fs.writeFileSync(path.join(cwd, "app.ts"), "export const answer = 41;\n");
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	git("add", "-A");
	git("commit", "-q", "-m", "init");

	resetOctocodeEnv();
	Object.assign(process.env, {
		HOME: home,
		OCTOCODE_CODING_AGENT_DIR: path.join(root, "agent"),
		OCTOCODE_HOME: path.join(home, ".octocode"),
		OCTOCODE_AGENT_DB: path.join(root, "team.sqlite"),
		OCTOCODE_MCP: "1",
		// Do not retain the research daemon for this disposable project.
		OCTOCODE_STORAGE_MODE: "memory",
		OCTOCODE_PERMISSION: "workspace",
	});
	// Subagents re-run the current `octocode` script: point it at the scripted stand-in.
	const bin = path.join(root, "bin");
	fs.mkdirSync(bin);
	fs.copyFileSync(path.join(HERE, "subagent-fake-host.cjs"), path.join(bin, "octocode"));
	process.argv[1] = path.join(bin, "octocode");

	faux = createFauxCore({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow: 200_000, maxTokens: 4_096 }] as never,
	});
	const provider: FeatureRegister = (api) => {
		api.providers.register("faux", {
			name: "Faux",
			api: faux.api,
			baseUrl: "http://127.0.0.1:0",
			apiKey: "test",
			models: faux.models.map((model) => ({ ...model, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
			streamSimple: faux.streamSimple,
		} as never);
	};
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false }, toggles: harnessToggles("claude") });
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: path.join(root, "agent"),
		settingsManager,
		nativeFeatures: nativeFeatureSet(),
		features: testFeatures([{ name: "faux-provider", factory: provider }]),
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	({ session, services } = await createTestSession({
		cwd,
		agentDir: path.join(root, "agent"),
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
	}));
	session.subscribe((event) => {
		if (event.type === "agent_start") unsettled = true;
		else if (event.type === "agent_settled") unsettled = false;
	});
	await session.bindFeatures({ uiContext: ui, mode: "rpc", shutdownHandler: () => undefined } as never);
	await session.setModel(session.modelRuntime.getModel("faux", "faux-1")!);
}, 60_000);

afterAll(async () => {
	if (session) await endTestSession(session, services);
	process.env = savedEnv;
	process.argv[1] = savedArgv!;
});

describe("Native features through the SDK", () => {
	it("registers every tool and command, keeps the banner out of the session and picks up ~/.claude skills", async () => {
		const [turn] = await run("hello", [say("ready")]);
		for (const name of ["file", "bash", "web", "agent", "askUser", "backlog", "backlogPlan", "archive"])
			expect(turn.tools).toContain(name);
		// Browsing is the browser MCP server's; no native `browser` tool is registered.
		expect(session.getAllTools().map((tool) => tool.name)).not.toContain("browser");
		const commands = session.featureHost.getRegisteredCommands().map((command) => command.name);
		for (const name of [
			"status",
			"agents",
			"harness",
			"resume",
			"permissions",
			"backlog",
			"memory",
			"rewind",
			"api",
			"mcp",
			// `/web` opens the live workspace (`remote/register.ts`); `/octocode` runs the research CLI (`cli/command.ts`).
			"web",
			"octocode",
		])
			expect(commands).toContain(name);
		expect(commands.filter((name) => name === "mcp")).toHaveLength(1);
		// Folded into /harness: one name per command.
		for (const retired of ["plugins", "hooks", "config"]) expect(commands).not.toContain(retired);
		// Skills are listed in the `skill` tool's description, not in the system prompt.
		expect(turn.skillCatalog).toContain("demo-skill");
		expect(session.systemPrompt).not.toContain("demo-skill");
		expect(turn.context).toContain("<delegation>");
		// Only resume state and diagnostic stall records belong here. The banner stays in the TUI.
		for (const entry of session.sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType === TEAM_ENTRY || entry.customType === RECENT_TOOLS_ENTRY)
				continue;
			expect(entry.customType).toBe(STALL_ENTRY);
			expect(entry.data).toEqual({
				version: 1,
				from: expect.any(Number),
				at: expect.any(Number),
				maxMs: expect.any(Number),
				p99Ms: expect.any(Number),
				during: expect.any(String),
			});
			expect((entry.data as { maxMs: number }).maxMs).toBeGreaterThanOrEqual(STALL_MS);
		}
		expect(turn.context).not.toContain(STALL_ENTRY);
		expect((ui as { header?: unknown }).header).toBeUndefined();
		expect((ui as { title?: string }).title).toBeUndefined();
		// SessionStart hook output reaches the model once, as data.
		expect(turn.context).toContain("hook says: project uses tabs");
	});

	it("runs direct native commands and the research CLI without a model call", async () => {
		await session.prompt("/status");
		// `/status` lists each MCP server's connection state (`status-command.ts`), not an `Octocode MCP:` summary line.
		expect(note(/^Octocode \d/)).toMatch(/^MCPs \(\d+\)\n(?:.*\n)*? {2}octocode: connected;/m);
		expect(note(/^Octocode \d/)).toMatch(/Subagents: .*researcher/);
		expect(note(/^Octocode \d/)).toMatch(/^Skills \([1-9]\d*\)$/m);
		expect(note(/^Octocode \d/)).toMatch(/Hooks: (off|on)/);
		// Without `--cli`, a session with a screen opens the web settings instead.
		await session.prompt("/harness hooks --cli");
		expect(note(/^Hooks: /)).toMatch(/Hook files[\s\S]*settings\.json/);
		const beforeRequests = turns.length;
		// `/octocode` passes its arguments to the research CLI verbatim and never reaches the model; without a terminal the
		// CLI's own output is the result, a warning when it exits with an error. No case here may sign in for real.
		await session.prompt("/octocode --version");
		expect(ui.notes.at(-1)).toMatchObject({
			message: expect.stringMatching(/^octocode-mcp \d+\.\d+\.\d+(\+[0-9A-Za-z.-]+)?$/),
			type: "info",
		});
		// An unknown option still goes to the CLI (only an unknown first word that is not an option becomes a prompt).
		await session.prompt("/octocode --no-such-flag");
		expect(ui.notes.at(-1)).toMatchObject({ message: expect.stringContaining("no-such-flag"), type: "warning" });
		expect(turns).toHaveLength(beforeRequests);
		await session.prompt("/agents");
		// A mode change reaches the model as one hidden message, never through the cached system prompt.
		const prompt = session.systemPrompt;
		await session.prompt("/permissions manual");
		expect(session.systemPrompt).toBe(prompt);
		await session.prompt("/permissions");
		// The report is the newest note: choosing a mode without a UI also says "Permission mode: manual — …".
		expect(ui.notes.at(-1)?.message).toMatch(/^Permission mode: manual —[\s\S]*Session grants:[\s\S]*not a sandbox/);
		await session.prompt("/permissions workspace");
		const notes = session.sessionManager
			.getEntries()
			.filter((entry) => entry.type === "custom_message" && entry.customType === "octocode-permission");
		expect(notes.length).toBeGreaterThan(0);
		expect(notes.every((entry) => entry.type === "custom_message" && !entry.display)).toBe(true);
		expect(session.systemPrompt).toBe(prompt);
	});

	it("guards bash: a destructive command asks, a hook-blocked command is refused, hooks annotate results", async () => {
		ui.selects.push("Deny");
		const destructive = "rm -rf ~/.ssh/disposable-delete-target";
		const [, second] = await run("bash", [
			calls(
				nativeCall("bash", { command: destructive }),
				nativeCall("bash", { command: "echo forbidden" }),
				nativeCall("bash", { command: "echo fine" }),
			),
			say("done"),
		]);
		const [danger, blocked, fine] = second.results;
		expect(danger).toMatchObject({ isError: true });
		expect(danger.text).toContain(destructive);
		expect(blocked).toMatchObject({ isError: true });
		expect(blocked.text).toContain("no forbidden words");
		expect(fine.text).toMatch(/fine[\s\S]*post hook saw Bash/);
	});

	it("replaces Octocode bash: a deadline in its schema, and a background job wakes the session with its result", async () => {
		const bashParameters = session.getAllTools().find((tool) => tool.name === "bash")?.parameters as {
			properties?: Record<string, unknown>;
		};
		expect(Object.keys(bashParameters.properties ?? {})).toEqual(expect.arrayContaining(["timeout", "background"]));
		const start = turns.length;
		// Finish the job only after the first turn settles, so this tests the idle wake independently of shell timing.
		try {
			await run("bash in the background", [
				calls(
					nativeCall("bash", {
						command: "echo bg-output; while [ ! -f release-bg-job ]; do sleep 0.05; done",
						background: true,
						timeout: 20,
					}),
				),
				say("started"),
				say("saw it"),
			]);
			expect(turns).toHaveLength(start + 2);
		} finally {
			fs.writeFileSync(path.join(cwd, "release-bg-job"), "");
		}
		await vi.waitFor(() => expect(turns).toHaveLength(start + 3), { timeout: 10_000 });
		const [, started, woken] = turns.slice(start);
		expect(started.results[0].text).toMatch(/bash-\d+/);
		expect(woken.context).toMatch(/bash-\d+[\s\S]*echo bg-output[\s\S]*bg-output/);
	});

	it("asks before web fetches a loopback URL, and fetches nothing when denied", async () => {
		ui.selects.push("Deny");
		const [, second] = await run("web", [calls(nativeCall("web", { url: "http://127.0.0.1:9/secret" })), say("done")]);
		expect(second.results[0]).toMatchObject({ toolName: "web", isError: true });
		expect(second.results[0].text).toContain("http://127.0.0.1:9/secret");
	});

	it("rejects ambiguous web requests through Octocode instead of choosing one operation", async () => {
		const [, second] = await run("web", [
			calls(nativeCall("web", { url: "https://example.com", query: "example" })),
			say("done"),
		]);
		expect(second.results[0]).toMatchObject({ toolName: "web", isError: true });
		expect(second.results[0].text).not.toBe("");
	});

	it("checkpoints file changes and /rewind restores them", async () => {
		await run("edit", [
			calls(fauxToolCall("mcp__octocode__localFetch", { queries: [{ path: path.join(cwd, "app.ts") }] })),
			calls(
				nativeCall("edit", {
					reason: "Bump the answer",
					queries: [{ reason: "bump", path: "app.ts", edits: [{ oldText: "41", newText: "42" }] }],
				}),
			),
			say("done"),
		]);
		expect(fs.readFileSync(path.join(cwd, "app.ts"), "utf8")).toBe("export const answer = 42;\n");
		// Restoring overwrites files and cannot be undone, so `/rewind` asks first when a UI can answer (`checkpoint-command.ts`).
		ui.selects.push("Cancel");
		await session.prompt("/rewind");
		expect(ui.notes.at(-1)?.message).toBe("Cancelled: nothing was rewound.");
		expect(fs.readFileSync(path.join(cwd, "app.ts"), "utf8")).toBe("export const answer = 42;\n");
		ui.selects.push("Rewind");
		await session.prompt("/rewind");
		expect(fs.readFileSync(path.join(cwd, "app.ts"), "utf8")).toBe("export const answer = 41;\n");
		expect(note(/app\.ts/)).toBeDefined();
	});

	it("asks the user through RPC dialogs", async () => {
		ui.selects.push("2. B — b");
		const question = {
			question: "Which?",
			header: "Pick",
			options: [
				{ label: "A (Recommended)", description: "a" },
				{ label: "B", description: "b" },
			],
		};
		const [, second] = await run("ask", [calls(nativeCall("askUser", { questions: [question] })), say("done")]);
		expect(second.results[0].text).toMatch(/Which\?[\s\S]*B/);
	});

	it("coordinates with a peer: locks, refused edits on held paths and messages both ways", async () => {
		const peerHost = fakeHost();
		const peer = new Team(peerHost.api);
		peer.start(fakeCtx({ cwd }));
		peer.join("peer reviewer");
		expect(peer.lock(["held.txt"], "review").ok).toBe(true);
		const replies = [
			calls(agentCall("coordinate", { action: "join", goal: "main" })),
			calls(agentCall("coordinate", { action: "lock", paths: ["held.txt", "mine.txt"] })),
			calls(
				nativeCall("file", {
					reason: "Try the held file",
					queries: [{ reason: "try", type: "write", path: "held.txt", content: "x" }],
				}),
			),
			calls(agentCall("coordinate", { action: "list" })),
			calls(agentCall("message", { to: peer.id!, message: "please release held.txt", replyRequired: false })),
			say("done"),
		];
		const t = await run("team", replies);
		// The join replies with the member list: this session's row, with the goal it joined with.
		expect(t[1].results[0].text).toMatch(/^\S+ \(you\) · .*\n {2}goal: main$/m);
		expect(t[2].results[0]).toMatchObject({ isError: true });
		expect(t[2].results[0].text).toContain(peer.id);
		expect(t[3].results[0].text).toMatch(/held\.txt/);
		expect(t[4].results[0].text).toContain(peer.id);
		expect(t[5].results[0].isError).toBe(false);
		await vi.waitFor(() => expect(JSON.stringify(peerHost.sent)).toContain("please release held.txt"), {
			timeout: 5_000,
		});
		const requests = turns.length;
		await session.prompt(`/agents tell ${peer.id} ${"q".repeat(9_000)}`);
		// Over the limit it is delivered, not refused: the head and the path of a file holding all 9,000 characters.
		await vi.waitFor(() => expect(JSON.stringify(peerHost.sent)).toContain("[Full message (9000 characters): "), {
			timeout: 5_000,
		});
		expect(turns).toHaveLength(requests);
		peer.leave();
		// The peer left with message #1 unread: within a heartbeat this session is told once, without a turn.
		await vi.waitFor(
			() => expect(JSON.stringify(session.messages)).toMatch(/Message #1 to \S+ was not read: \S+ left the team first/),
			{ timeout: 15_000 },
		);
	});

	it("runs a subagent and an isolated subagent whose changes /agents merge brings in", async () => {
		// Isolation creates a worktree, so the parent asks "Trust new worktree?" once; the user says yes.
		ui.confirms.push(true);
		const t = await run("delegate", [
			calls(
				agentCall("task", { goal: "check things", task: "report facts", profile: "researcher" }),
				agentCall("task", { goal: "check things", task: "edit in a worktree", isolate: "worktree" }),
			),
			say("done"),
		]);
		const [plain, isolated] = t.at(-1)!.results;
		expect(plain.text).toMatch(/report \{/);
		// A long report is bounded and kept on disk (the next test pins that); a researcher's role names its skills, so no
		// inherited catalog pads its facts and they may fit inline.
		const full = /Full report: (.+) \(read only the parts you need\)/.exec(plain.text)?.[1];
		expect(full ? fs.readFileSync(full, "utf8") : plain.text).toMatch(/"subagent":"1"/);
		expect(isolated.text).toMatch(/refs\/octocode\/[\w-]+/);
		// No item was named, so the saved change gets one: it is not done until merged or discarded.
		expect(isolated.text).toMatch(/refs\/octocode\/[\w-]+[\s\S]*B1/);
		expect(fs.existsSync(path.join(cwd, "child.txt"))).toBe(false);
		const id = /refs\/octocode\/([\w-]+)/.exec(isolated.text)![1];
		await session.prompt(`/agents merge ${id}`);
		expect(fs.readFileSync(path.join(cwd, "child.txt"), "utf8")).toBe("from the child\n");
	}, 60_000);

	it("bounds a long child report through the real Octocode tool flow and preserves it on disk", async () => {
		const t = await run("long delegation", [
			calls(agentCall("task", { goal: "check things", task: "long report", profile: "researcher" })),
			say("done"),
		]);
		const result = t.at(-1)!.results[0];
		expect(result.isError).toBe(false);
		expect(Buffer.byteLength(result.text)).toBeLessThan(9 * 1024);
		const file = /Full report: (.+) \(read only the parts you need\)/.exec(result.text)![1];
		expect(fs.readFileSync(file, "utf8")).toMatch(/the end$/);
	}, 60_000);

	it("runs background subagents: answers arrive as messages and /agents kill stops one", async () => {
		const before = turns.length;
		const t = await run("background", [
			calls(
				agentCall("task", { goal: "check things", task: "report later", background: true }),
				agentCall("task", { goal: "check things", task: "slow job", background: true }),
			),
			say("waiting"),
			say("got it"),
			say("ok"),
			say("ok"),
		]);
		const [later, slow] = t[1].results;
		const laterId = /^Started (\S+) .* in the background/.exec(later.text)![1];
		const slowId = /^Started (\S+) .* in the background/.exec(slow.text)![1];
		// The finished child's own report reaches the model in a turn of this test (it wakes the session when it arrives
		// after the run). Earlier tests' reports are in the transcript too: only this child's id proves its report arrived.
		const report = new RegExp(`Background subagent ${laterId} \\([^)]*\\) (reported \\w+|finished) \\(`);
		await vi.waitFor(() => expect(turns.slice(before).some((turn) => report.test(turn.context))).toBe(true), {
			timeout: 20_000,
		});
		await settled();
		await session.prompt("/agents kill");
		expect(note(/Running: /)).toBeDefined();
		// The reported child is done: the slow one alone still runs.
		expect(/Running: (.+)$/.exec(note(/Running: /)!)![1].split(", ")).toEqual([slowId]);
		ui.confirms.push(true);
		await session.prompt(`/agents kill ${slowId}`);
		expect(note(new RegExp(`^Stopping ${slowId}`))).toBeDefined();
		// A stop the user asked for wakes no turn: its report is delivered as a session message.
		const cancelled = new RegExp(`Background subagent ${slowId} \\([^)]*\\) cancelled by the user`);
		const delivered = () =>
			session.sessionManager
				.getEntries()
				.flatMap((entry) =>
					entry.type === "custom_message" && entry.customType === "octocode-agent-result"
						? [JSON.stringify(entry.content)]
						: [],
				);
		await vi.waitFor(() => expect(delivered().some((content) => cancelled.test(content))).toBe(true), {
			timeout: 20_000,
		});
	}, 60_000);

	it("tracks backlog items and memories with the tools, refuses secrets, and does not re-send a memory its save showed", async () => {
		const t = await run("track work", [
			calls(
				nativeCall("backlogPlan", {
					op: "add",
					items: [
						{
							title: "Raise the answer to 43",
							goal: "The answer constant is 43; tests pass.",
							why: "app.ts holds it",
							priority: "p1",
						},
					],
				}),
			),
			calls(nativeCall("backlogPlan", { op: "list", states: ["backlog"] })),
			calls(
				nativeCall("backlog", {
					op: "claim",
					id: "B2",
					why: "Keep the answer correct",
					goal: "The answer constant is 43; tests pass.",
				}),
			),
			calls(nativeCall("backlog", { op: "done", id: "B2" })),
			calls(
				nativeCall("backlog", {
					op: "done",
					id: "B2",
					completion: {
						summary: "Changed app.ts; verified by reading it back.",
						files: [{ path: "app.ts", role: "changed" }],
						verification: { status: "passed", summary: "Read app.ts" },
						operationKey: "feature-e2e-complete",
					},
				}),
			),
			calls(
				nativeCall("memory", {
					op: "set",
					title: "The answer constant lives in app.ts",
					body: "Exported as answer from app.ts at the repository root.",
					keywords: "answer constant export",
				}),
			),
			calls(
				nativeCall("memory", {
					op: "search",
					keywords: "answer constant",
				}),
			),
			calls(
				nativeCall("memory", {
					op: "set",
					title: "Deploy token",
					body: `use ghp_${"a".repeat(36)}`,
				}),
			),
			say("done"),
		]);
		const [added, listed, claimed, noNote, done, saved, found, secret] = t.slice(1).map((turn) => turn.results[0]);
		expect(added.text).toMatch(/^Added B2\b/);
		expect(listed.text).toContain("B2");
		expect(claimed.text).toMatch(/^Updated B2\b/);
		expect(noNote).toMatchObject({ isError: true });
		expect(noNote.text).toMatch(/needs completion/);
		expect(done).toMatchObject({ isError: false });
		expect(saved.text).toMatch(/^Saved M\d+/);
		expect(found.text).toContain("The answer constant lives in app.ts");
		expect(secret).toMatchObject({ isError: true });
		expect(secret.text).toMatch(/GitHub token/);
		// The save result already showed this version, so a later prompt on the topic does not inject it again
		// (memory-write-seen.test.ts covers recall after an edit elsewhere).
		const [next] = await run("where is the answer constant exported?", [say("in app.ts")]);
		expect(next.context).toContain("The answer constant lives in app.ts");
		expect(next.context).not.toContain("[octocode-memory");
	});

	it("prints /backlog, memory and sessions as text without a UI", async () => {
		const runner = session.featureHost;
		runner.setUIContext(undefined, "print");
		const notify = vi.spyOn(runner.getUIContext(), "notify");
		let out: string[];
		try {
			await session.prompt("/backlog add Document the board");
			await session.prompt("/backlog B3 todo");
			await session.prompt("/backlog");
			await session.prompt("/memory add Tabs everywhere — the project indents with tabs");
			await session.prompt("/memory");
			await session.prompt("/memory search answer");
			await session.prompt("/resume");
			out = notify.mock.calls.map((call) => call[0]);
		} finally {
			notify.mockRestore();
			runner.setUIContext(ui, "rpc");
		}
		const board = out.find((text) => /^Todo \(|^Done \(|^Ongoing \(/m.test(text) && text.includes("B2"))!;
		expect(board).toMatch(
			/Todo \(2\)[\s\S]*B3[\s\S]*Document the board[\s\S]*Land isolated change[\s\S]*Done \(1\)[\s\S]*B2/,
		);
		expect(out.some((text) => /^Moved B3\b/.test(text))).toBe(true);
		expect(out.some((text) => /^Saved M\d+ .*Tabs everywhere/.test(text))).toBe(true);
		const listed = out.find((text) => text.startsWith("Memories (recall main)"))!;
		expect(listed).toMatch(/^Workspace:$/m);
		expect(listed).toContain("Tabs everywhere");
		expect(listed).toContain("The answer constant lives in app.ts");
		expect(out.find((text) => text.startsWith('Memories matching "answer"'))).toContain(
			"The answer constant lives in app.ts",
		);
		expect(out.find((text) => text.startsWith("Sessions ("))).toContain(session.sessionManager.getSessionId());
	});

	it("restarts cleanly on reload (shutdown, then a fresh session_start)", async () => {
		await session.reload();
		const [turn] = await run("after reload", [say("ok")]);
		expect(turn.tools).toContain("agent");
	});
});

vi.mock("../../src/config.ts", async (original) => ({
	...(await original<typeof NativeConfig>()),
	getCliInvocation: () => ({ command: process.execPath, prefix: [process.argv[1]] }),
}));
