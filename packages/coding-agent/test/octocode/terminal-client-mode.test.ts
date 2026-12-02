import fs from "node:fs";
import path from "node:path";
import type { Question, Reply } from "@octocodeai/octocode-contracts";
import { createFauxCore, fauxAssistantMessage, type TranscriptContext } from "@octocodeai/octocode-ai";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import type { AgentSessionServices } from "../../src/core/agent-session-services.ts";
import type { FeatureRegister, SessionUI, UiMode } from "../../src/core/features/index.ts";
import type { ClientUiEvent } from "../../src/core/features/types/ui.ts";
import { withInputOrigin } from "../../src/core/input-origin.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { createSessionUI, type PendingUiRequests } from "../../src/modes/rpc/rpc-mode/ui-context.ts";
import { testFeatures } from "../helpers/features.ts";
import { nativeFeatureSet } from "../helpers/native-features.ts";
import { createTestSession, endTestSession } from "../helpers/session.ts";
import { nativeCall } from "./e2e-calls.ts";
import { resetOctocodeEnv, tmp, trustFolder } from "./helpers.ts";

/**
 * The `terminal-client` mode (a terminal UI in another process) through the real Octocode runtime with a scripted model:
 * the person at the terminal is served as in the TUI (footer, working line, notifications, Shift+Tab), and everything
 * reaches the client as serializable requests, as over RPC, so a question is answered instead of cancelled.
 */

const savedEnv = { ...process.env };
const sessions: Array<{ session: AgentSession; services: AgentSessionServices }> = [];

// Ended as the product ends a session (`session_shutdown` first), so the features bound to a UI stop their timers.
afterEach(async () => {
	for (const { session, services } of sessions.splice(0)) await endTestSession(session, services);
	vi.restoreAllMocks();
});

afterAll(() => {
	for (const key of Object.keys(process.env)) delete process.env[key];
	Object.assign(process.env, savedEnv);
});

type Request = { type: string; id: string; method?: string; questions?: Question[]; title?: string };

/** A client-mode UI as the bridge builds it: the RPC request UI plus the client members, every frame recorded. */
function clientUi() {
	const requests: Request[] = [];
	const pending: PendingUiRequests = new Map();
	const footer: Array<Record<string, unknown>> = [];
	const working: Array<string | undefined> = [];
	const signals: string[] = [];
	const listeners = new Set<(event: ClientUiEvent) => unknown>();
	/** Checks waiting for a request or a signal to arrive, each resolved once it holds. */
	const waiting = new Set<{ holds: () => boolean; resolve: () => void }>();
	const arrived = () => {
		for (const waiter of waiting)
			if (waiter.holds()) {
				waiting.delete(waiter);
				waiter.resolve();
			}
	};
	/** Resolves once `holds` is true: at once, or when the request or signal that makes it true arrives. */
	const until = (holds: () => boolean) =>
		holds() ? Promise.resolve() : new Promise<void>((resolve) => void waiting.add({ holds, resolve }));
	const ui: SessionUI = {
		...createSessionUI(
			(record) => {
				requests.push(record as Request);
				arrived();
			},
			pending,
			{ ask: true },
		),
		setWorkingMessage: (message?: string) => void working.push(message),
		setFooterState: (state) => void footer.push(JSON.parse(JSON.stringify(state)) as Record<string, unknown>),
		signalTerminal: (sequence) => {
			signals.push(sequence);
			arrived();
		},
		onClientEvent: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
	/** What the bridge does with a client event: under the terminal's origin, answered with the listeners' outcome. */
	const emit = (event: ClientUiEvent) =>
		withInputOrigin("terminal", () => Promise.all([...listeners].map((listener) => listener(event))));
	const answer = (id: string, response: Record<string, unknown>) =>
		pending.get(id)?.resolve({ type: "extension_ui_response", id, ...response } as never);
	return { ui, requests, footer, working, signals, listeners, emit, answer, until };
}

/** The tool results the model was sent in the turn after a call. */
function toolResults(context: TranscriptContext): string[] {
	const found: string[] = [];
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index] as { role: string; content?: unknown };
		if (message.role === "system") continue;
		if (message.role !== "toolResult") break;
		found.unshift(
			Array.isArray(message.content) ? message.content.map((part: { text?: string }) => part.text ?? "").join("") : "",
		);
	}
	return found;
}

/** An Octocode session in a fresh trusted project, bound in `mode` with a client-mode UI. */
async function boundSession(mode: UiMode, env: Record<string, string> = {}) {
	const root = fs.realpathSync(tmp("octocode-client-mode-"));
	const cwd = path.join(root, "project");
	fs.mkdirSync(path.join(cwd, ".octocode"), { recursive: true });
	fs.writeFileSync(path.join(cwd, ".octocode", "settings.json"), "{}");
	resetOctocodeEnv();
	delete process.env.TMUX;
	Object.assign(
		process.env,
		{
			OCTOCODE_CODING_AGENT_DIR: path.join(root, "agent"),
			OCTOCODE_AGENT_DB: path.join(root, "team.sqlite"),
			OCTOCODE_MCP: "0",
			OCTOCODE_PERMISSION: "workspace",
			OCTOCODE_NOTIFY_METHOD: "bel",
		},
		env,
	);
	fs.mkdirSync(path.join(root, "agent"), { recursive: true });
	trustFolder(cwd);
	const faux = createFauxCore({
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
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: false } });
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
	const { session, services } = await createTestSession({
		cwd,
		agentDir: path.join(root, "agent"),
		resourceLoader,
		settingsManager,
		sessionManager: SessionManager.inMemory(cwd),
	});
	sessions.push({ session, services });
	const client = clientUi();
	await session.bindFeatures({ mode, uiContext: client.ui, shutdownHandler: () => undefined });
	await session.setModel(session.modelRuntime.getModel("faux", "faux-1")!);
	const turns: string[][] = [];
	const respond = (replies: Array<() => ReturnType<typeof fauxAssistantMessage>>) =>
		faux.setResponses(
			replies.map((reply) => (context: TranscriptContext) => {
				turns.push(toolResults(context));
				return reply();
			}),
		);
	return { session, client, respond, turns, cwd };
}

const DATABASE_QUESTION = {
	questions: [
		{
			question: "Which database should the service use?",
			header: "Database",
			options: [
				{ label: "Postgres (Recommended)", description: "Scales with the team" },
				{ label: "SQLite", description: "One file, no server" },
			],
		},
	],
};
const asks = () => () => fauxAssistantMessage(nativeCall("askUser", DATABASE_QUESTION), { stopReason: "toolUse" });

describe("a question the model asks a terminal client", () => {
	it("reaches the client as one ask request, and the client's reply is the model's answer", async () => {
		const { session, client, respond, turns } = await boundSession("terminal-client");
		respond([asks(), () => fauxAssistantMessage("Using SQLite.")]);
		const run = session.prompt("set up storage");
		await client.until(() => client.requests.some((request) => request.method === "ask"));
		expect(client.requests.filter((request) => request.method === "ask")).toHaveLength(1);
		const request = client.requests.find((each) => each.method === "ask")!;
		const [question] = request.questions!;
		const sqlite = question.options!.find((option) => option.label.startsWith("SQLite"))!;
		const replies: Reply[] = [{ id: question.id, picks: [sqlite.id] }];
		client.answer(request.id, { replies });
		await run;
		expect(turns[1]).toHaveLength(1);
		expect(turns[1][0]).toContain("SQLite");
		expect(turns[1][0]).not.toMatch(/^Cancelled/);
	}, 60_000);

	it("is cancelled unasked when the same UI is bound as the TUI, which draws questions as components", async () => {
		const { session, client, respond, turns } = await boundSession("tui", { OCTOCODE_NOTIFY: "off" });
		respond([asks(), () => fauxAssistantMessage("No answer.")]);
		await session.prompt("set up storage");
		expect(client.requests.filter((request) => request.method === "ask")).toEqual([]);
		expect(turns[1][0]).toMatch(/^Cancelled/);
	}, 60_000);
});

describe("the terminal surfaces of a terminal client", () => {
	it("publishes the footer state from session start, then the run's spend and its end", async () => {
		const { session, client, respond } = await boundSession("terminal-client");
		const first = client.footer[0];
		expect(first).toMatchObject({ running: false, cwd: session.sessionManager.getCwd(), reported: [] });
		const sampled = client.footer.at(-1)!;
		expect(sampled).toMatchObject({ model: "faux-1", chip: { mode: "workspace" } });
		expect((sampled.context as { window: number }).window).toBeGreaterThan(0);
		respond([() => fauxAssistantMessage("Hello there.")]);
		await session.prompt("hi");
		expect(client.footer.some((state) => state.running === true)).toBe(true);
		const last = client.footer.at(-1)!;
		expect(last.running).toBe(false);
		expect((last.usage as { output: number }).output).toBeGreaterThan(0);
		// The light carries the time it last changed, for the client's done-light settle.
		const lit = client.footer.filter((state) => state.activity !== undefined);
		expect(lit.length).toBeGreaterThan(0);
		for (const state of lit) expect(state.activitySince).toBeGreaterThan(1_700_000_000_000);
	}, 60_000);

	it("sends the working line while a run lasts and clears it when the run settles", async () => {
		const { session, client, respond } = await boundSession("terminal-client");
		respond([() => fauxAssistantMessage("Hello there.")]);
		await session.prompt("hi");
		expect(client.working.some((line) => typeof line === "string" && line.length > 0)).toBe(true);
		expect(client.working.at(-1)).toBeUndefined();
	}, 60_000);

	it("cycles the permission mode on the client's Shift+Tab, answers that it changed and shows the new chip", async () => {
		const { client } = await boundSession("terminal-client");
		const outcomes = await client.emit({ type: "permission.cycle" });
		expect(outcomes).toContain(true);
		expect(client.footer.at(-1)?.chip).toMatchObject({ mode: "manual" });
	}, 60_000);

	it("signals an answer ready through the client while its terminal is unfocused, and never writes focus reports itself", async () => {
		const write = vi.spyOn(process.stdout, "write");
		const { session, client, respond } = await boundSession("terminal-client");
		await client.emit({ type: "focus", focused: false });
		respond([() => fauxAssistantMessage("All done.")]);
		await session.prompt("finish up");
		await client.until(() => client.signals.length > 0);
		expect(client.signals).toEqual(["\x07"]);
		const written = write.mock.calls.map(([chunk]) => String(chunk));
		expect(written.some((chunk) => chunk.includes("\x1b[?1004"))).toBe(false);
		// The title is the client's to paint.
		expect(client.requests.some((request) => request.method === "setTitle")).toBe(true);
	}, 60_000);
});
