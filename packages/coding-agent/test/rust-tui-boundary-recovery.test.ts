import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApplicationEventSchema, QuestionSchema, TerminalResponseDataSchemas } from "@octocodeai/octocode-contracts";
import {
	ConfigSnapshotSchema,
	ProviderTestReportSchema,
	ResolvedAgentSpecSchema,
} from "@octocodeai/octocode-contracts/config";
import { AttachToolStatesSchema, DaemonReposSchema, RemoteLinkSchema } from "@octocodeai/octocode-contracts/daemon";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.ts";
import { readCrashLog } from "../src/core/crash-log.ts";
import type { SessionUI } from "../src/core/features/index.ts";
import { getWarningRegistry } from "../src/core/application/warnings.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { SessionWriteError } from "../src/core/session-manager/session-io.ts";
import { Bridge } from "../src/modes/rust-tui/bridge.ts";
import { askDialog } from "../src/modes/rust-tui/dialog.ts";
import { runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { SessionPickers } from "../src/modes/rust-tui/pick-session.ts";
import { approvalQuestion, choice, fromAskUser } from "../src/octocode/ask/question.ts";
import { resolveAgents } from "../src/octocode/harness-agents/resolve.ts";
import { runnerResult } from "../src/octocode/subagents/provider-test.ts";
import { awaitingFor } from "../src/octocode/ui/awaiting.ts";
import { buildConfigSnapshot } from "../src/octocode/web-daemon/config-status.ts";
import { RemotePublisher } from "../src/octocode/web-daemon/remote/publisher.ts";
import { RepoCatalog } from "../src/octocode/web-daemon/repos.ts";
import { sessionToolStates } from "../src/octocode/web-daemon/session-tools.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxReply } from "./rust-tui-bridge-runtime.ts";

/** A failed UI or host-state call is logged, noticed and survived; the session keeps answering. */

const cleanups: Array<() => unknown> = [];
let agentDir: string;
let previousDir: string | undefined;
beforeEach(() => {
	agentDir = mkdtempSync(join(tmpdir(), "boundary-agent-"));
	previousDir = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = agentDir;
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	if (previousDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = previousDir;
	rmSync(agentDir, { recursive: true, force: true });
});

async function start(extraFeature?: Parameters<typeof createBridgeRuntime>[0]) {
	let ui: SessionUI | undefined;
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime({
		feature: (api) => {
			api.bus.on("session_start", (_event, ctx) => {
				ui = ctx.ui;
			});
			extraFeature?.feature?.(api);
		},
	});
	cleanups.push(env.cleanup);
	const outcome = runRustTuiMode(env.runtime, {
		client: peer.client,
		consoleLogFile: join(env.dir, "console.log"),
		createFolderTrustAsker: () => async () => ({ ok: true }),
	});
	const client = await peer.connected;
	cleanups.push(async () => {
		client.die("SIGKILL");
		await Promise.race([outcome.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 50))]);
	});
	client.send(helloFrame());
	await client.wait((frame) => frame.type === "snapshot");
	return { client, env, outcome, ui: () => ui };
}

const notices = (client: { frames: Array<{ type: string; request?: unknown }> }) =>
	client.frames.flatMap((frame) => {
		const request = frame.request as { method?: string; message?: string; notifyType?: string } | undefined;
		return frame.type === "ui.request" && request?.method === "notify" ? [request] : [];
	});

describe("the bridge's host-state boundaries", () => {
	it("recovers an invalid footer state: logged as recovered, shown as an error notice, session still answers", async () => {
		const { client, outcome, ui } = await start();
		const invalid = { usage: { input: "many" } };
		expect(() => ui()?.setFooterState?.(invalid)).not.toThrow();
		expect(() => ui()?.setFooterState?.(invalid)).not.toThrow();

		await client.wait(() => notices(client).some((n) => n.message?.includes("footer state")), 0);
		const shown = notices(client).filter((n) => n.message?.includes("footer state"));
		expect(shown).toHaveLength(1); // the repeat is folded
		expect(shown[0]?.notifyType).toBe("error");
		const [record] = readCrashLog();
		expect(record).toMatchObject({ kind: "recovered", boundary: "footer state" });
		expect(record?.message).toContain("Invalid footer state");
		expect(record?.stack).toContain("footer.ts");

		// A valid state after the failure still reaches the client.
		const before = client.frames.filter((frame) => frame.type === "host.footer").length;
		ui()?.setStatus("after", "still alive");
		await client.wait(() => client.frames.filter((frame) => frame.type === "host.footer").length > before, 0);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	});

	it("recovers throwing widgets, feature handlers, terminal input listeners, and oversized warnings through BoundaryRecovery", async () => {
		const { client, env, outcome, ui } = await start({
			feature: (api) => {
				api.bus.on("input", () => {
					throw new Error("feature bus boom");
				});
			},
		});
		cleanups.push(() => getWarningRegistry().clear());
		env.faux.setResponses([fauxReply("ok")]);

		// 1. WarningEntry with extra keys clamps cleanly into host.meta without failing checkHostFrame
		getWarningRegistry().report({
			id: "warn-extra",
			source: "features",
			severity: "warning",
			title: "Feature warning",
			detail: ["line 1"],
			fix: { command: "/warnings", extraFixField: "strip-me" } as never,
		});
		await client.wait(
			(frame) =>
				frame.type === "host.meta" &&
				Array.isArray((frame as { warnings?: unknown[] }).warnings) &&
				((frame as { warnings?: unknown[] }).warnings?.length ?? 0) > 0,
			0,
		);
		expect(client.invalid).toEqual([]);

		// 2. Throwing widget mount/render recovers via BoundaryRecovery without throwing to the feature
		expect(() =>
			ui()?.setWidget("bad-widget", () => ({
				render() {
					throw new Error("widget render boom");
				},
				invalidate() {},
			})),
		).not.toThrow();

		// 3. Throwing raw terminal input listener recovers via BoundaryRecovery
		const off = ui()?.onTerminalInput(() => {
			throw new Error("input listener boom");
		});
		cleanups.push(() => off?.());
		client.send({ type: "input.key", data: "a" });

		// 4. Feature bus error routes through BoundaryRecovery (logged + error notice)
		await client.request({ type: "submit", text: "hi", intent: "send" });

		await vi.waitFor(() =>
			expect(readCrashLog().map((entry) => entry.boundary)).toEqual(
				expect.arrayContaining(["widget render (bad-widget)", "terminal input", "feature (<inline:2>)"]),
			),
		);
		await env.runtime.session.waitForIdle();
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	});

	it("bounds closed contract schemas for SessionPickers, Question/ApplicationAwaiting, ProviderTestReport, and RepoCatalog", async () => {
		// 1. SessionPickers strips unknown extras keys, clamps negative/non-finite counts, and clips overlong fields
		let openId = "";
		const pickers = new SessionPickers(
			{
				pending: new Map(),
				signal: new AbortController().signal,
				request: (req) => {
					openId = req.id;
				},
				dismiss: () => {},
			},
			() => ({
				getCwd: () => process.cwd(),
				getSessionDir: () => agentDir,
				usesDefaultSessionDir: () => false,
				getSessionFile: () => undefined,
				appendSessionInfo: () => "entry-1",
			}),
		);
		void pickers.pick({
			extras: () =>
				new Map([
					[
						"s1",
						{
							live: true,
							branch: "b".repeat(400),
							checkout: "c".repeat(400),
							worktree: "wt".repeat(200),
							cost: "$".repeat(100),
							files: -5,
							items: [""],
							agent: "a".repeat(400),
							children: 2.8,
							unexpectedField: "must-be-stripped",
						} as never,
					],
				]),
		});
		const listed = await pickers.list({ picker: openId, scope: "current" });
		// Validate directly against the closed TerminalResponseDataSchemas["sessions.list"]
		expect(Value.Check(TerminalResponseDataSchemas["sessions.list"], listed)).toBe(true);

		// 2. Question builders and awaitingFor clamp overlong text and strip extra option/question keys
		const [q1] = fromAskUser(
			[
				{
					question: "Q".repeat(5000),
					header: "H".repeat(200),
					options: [
						{ label: "L".repeat(500), description: "D".repeat(1000) },
						{ label: "Second", description: "Alt" },
					],
					forwarded: { label: "F".repeat(500), text: "B".repeat(30_000), ask: "Proceed?" },
				},
			],
			99_999,
		);
		const q2 = choice("id".repeat(50), "Choose", [{ label: "Opt", extraKey: 123 } as never, "Second"]);
		const q3 = approvalQuestion({
			id: "ap",
			view: {
				question: "Approve?",
				meta: Array.from({ length: 20 }, () => "M".repeat(600)),
				body: { text: "body", previewLines: 0 },
				options: [{ label: "Allow once", unexpected: true } as never, { label: "Allow similar" }],
			},
			roles: { "Allow once": "yes", "Allow similar": "yes" },
			approval: {
				toolCallId: "call".repeat(50),
				toolName: "bash".repeat(50),
				action: "exec".repeat(30),
				targets: Array.from({ length: 120 }, () => "T".repeat(5000)),
			},
		});
		const [, qNaN] = fromAskUser(
			[
				{ question: "First", options: [{ label: "A" }, { label: "B" }] },
				{ question: "Second", options: [{ label: "A" }, { label: "B" }] },
			],
			Number.NaN,
		);
		expect(Value.Check(QuestionSchema, q1)).toBe(true);
		expect(Value.Check(QuestionSchema, q2)).toBe(true);
		expect(Value.Check(QuestionSchema, q3)).toBe(true);
		expect(Value.Check(QuestionSchema, qNaN)).toBe(true);
		expect(new Set(q3.options?.map((o) => o.id)).size).toBe(2);
		const awaiting = awaitingFor({
			kind: "ask",
			id: "d".repeat(120),
			approval: true,
			questions: [{ ...q3, unexpectedTopKey: "strip-me" } as never],
		});
		expect(Value.Check(ApplicationEventSchema, { type: "session.awaiting", awaiting })).toBe(true);

		// 3. ProviderTestResult bounds id/name/at
		const runner = runnerResult({
			id: "r".repeat(300),
			name: "N".repeat(300),
			cli: true,
			adapter: true,
			checkedAt: -10,
			error: "E".repeat(2000),
		});
		expect(Value.Check(ProviderTestReportSchema, { results: [runner] })).toBe(true);

		// 4. RepoCatalog strips extra RepoInfo fields (root) when falling back to live sessions
		const catalog = new RepoCatalog({ ...process.env, [ENV_AGENT_DIR]: join(agentDir, "nonexistent-sub") }, {
			list: () => [
				{
					id: "s1",
					repoId: "r".repeat(100),
					repoName: "Repo".repeat(100),
					cwd: "/tmp",
					startedAt: 1,
					attached: true,
				},
			],
		} as never);
		const repos = catalog.summaries();
		expect(Value.Check(DaemonReposSchema, { repos })).toBe(true);

		// 5. Web-daemon ConfigSnapshot, ResolvedAgentSpec, AttachToolStates, and RemotePublisher stay valid under hostile inputs
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					"custom-p": {
						name: "Custom ".repeat(40),
						baseUrl: `https://example.com/${"x".repeat(700)}`,
						api: "openai-completions",
						models: [{ id: "m".repeat(350), contextWindow: 0, maxTokens: 999_999_999 }],
					},
				},
			}),
		);
		const configSnap = await buildConfigSnapshot({ agentDir, keychain: null, env: {} });
		expect(Value.Check(ConfigSnapshotSchema, configSnap)).toBe(true);

		const agents = resolveAgents({
			cwd: agentDir,
			agentDir,
			projectTrusted: false,
			settings: SettingsManager.inMemory(),
			live: { toolNames: () => ["", "t".repeat(350)] },
		});
		expect(agents.every((agent) => Value.Check(ResolvedAgentSpecSchema, agent))).toBe(true);

		const toolStates = sessionToolStates(
			{
				names: ["", "n".repeat(350)],
				declared: new Map([
					["", true],
					["k".repeat(300), true],
					["valid", false],
				]),
			},
			[
				{
					server: "s".repeat(350),
					connected: true,
					saved: true,
					tools: [{ name: "m".repeat(350), state: "direct", decidedBy: "default" }],
				},
			],
			["", "srv".repeat(120)],
		);
		expect(Value.Check(AttachToolStatesSchema, toolStates)).toBe(true);

		const publisher = new RemotePublisher({
			port: () => 4321,
			origin: () => "http://127.0.0.1:4321",
			tokens: () => ({ view: "v".repeat(64), remote: "r".repeat(64) }),
			rotate: () => {},
			build: "1.3.0",
			activity: () => {},
			host: () => ({ user: "u".repeat(300), hostname: "h".repeat(400) }),
		});
		expect(Value.Check(RemoteLinkSchema, publisher.publish({ transport: "ssh", access: "view" }))).toBe(true);
		const badRelay = {
			transport: "relay" as const,
			access: "view" as const,
			relayUrl: `wss://relay.example.com/${"p".repeat(1100)}`,
		};
		expect(() => publisher.publish(badRelay)).toThrow(/too long/);
	});

	it("settles askDialog immediately on invalid request or abort throw, recovers malformed stream events, and never swallows SessionWriteError", async () => {
		const pending = new Map();
		const abortCtrl = new AbortController();
		await expect(
			askDialog(
				{
					pending,
					signal: abortCtrl.signal,
					request: () => {
						throw new Error("Invalid ui.request frame");
					},
					dismiss: () => {},
				},
				{ method: "confirm", title: "T", message: "M" },
				() => true,
				false,
			),
		).rejects.toThrow("Invalid ui.request frame");
		expect(pending.size).toBe(0);

		const abortDialog = askDialog(
			{
				pending,
				signal: abortCtrl.signal,
				request: () => {},
				dismiss: () => {
					throw new Error("dismiss non-fatal failure");
				},
			},
			{ method: "confirm", title: "T", message: "M" },
			() => true,
			false,
		);
		abortCtrl.abort();
		await expect(abortDialog).resolves.toBe(false);

		const peer = createPeer();
		peer.connected.catch(() => undefined);
		cleanups.push(peer.close);
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const bridge = new Bridge(env.runtime, peer.client, helloFrame());
		cleanups.push(() => bridge.close());
		expect(() => bridge.fault(new SessionWriteError({ ok: false, error: "disk full", code: "ENOSPC" }))).toThrow(
			SessionWriteError,
		);
	});
});
