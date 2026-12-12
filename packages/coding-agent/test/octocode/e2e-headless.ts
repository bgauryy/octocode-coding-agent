import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
	createFauxCore,
	fauxAssistantMessage,
	type SimpleStreamOptions,
	type TranscriptContext,
} from "@octocodeai/octocode-ai";
import type { FeatureRegister } from "../../src/core/features/index.ts";
import { DefaultResourceLoader } from "../../src/core/resource-loader.ts";
import { createTestSession } from "../helpers/session.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { grantFolderWhenReady } from "../../src/octocode/trust/grants.ts";
import { resetOctocodeEnv, tmp } from "./helpers.ts";
import { testFeatures } from "../helpers/features.ts";
import { nativeFeatureSet } from "../helpers/native-features.ts";

/**
 * A headless Octocode session (no UI, as print and JSON mode run) in a fresh git repository, driven by a scripted model.
 * Only the model provider is faked; the extension, permission gate, tools and filesystem (inside a temp root) are real.
 */

export type ToolResult = { toolName: string; isError: boolean; text: string };
type Reply = (context: TranscriptContext, options?: SimpleStreamOptions) => ReturnType<typeof fauxAssistantMessage>;

/** The tool results the model was sent in the turn after a call. */
function toolResults(context: TranscriptContext): ToolResult[] {
	const found: ToolResult[] = [];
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
		found.unshift({ toolName: String(message.toolName), isError: message.isError === true, text });
	}
	return found;
}

export const say = (text: string) => () => fauxAssistantMessage(text);

const sessions: Array<{ dispose(): void }> = [];
const savedEnv = { ...process.env };

/** Disposes every session started since the last call. */
export function disposeSessions(): void {
	for (const session of sessions.splice(0)) session.dispose();
}

/** Puts back the environment the test file started with. */
export function restoreEnv(): void {
	for (const key of Object.keys(process.env)) delete process.env[key];
	Object.assign(process.env, savedEnv);
}

export interface HeadlessOptions {
	/** Extra `OCTOCODE_*` (or other) variables for the session. */
	env?: Record<string, string>;
	/** Runs in the repository before the session starts (files, symlinks, commits). */
	setup?: (paths: { root: string; cwd: string; home: string; outside: string }) => void;
	/** Opt into AGENTS.md files or supply the complete skill fixture (`<name>/SKILL.md` under each folder). Omit skillPaths to use normal discovery. */
	resources?: { contextFiles?: boolean; skillPaths?: string[] };
	/**
	 * A later session of an earlier one's repository, homes and database (that session's `root`): a new session, or the
	 * earlier session's file reopened (`resume`, a `sessionFile` of a `persist` session), as `--resume` does.
	 */
	reuse?: { root: string; resume?: string };
	/** Keep the session in a file under `<root>/sessions` (its `sessionFile`), so a later session can resume it. */
	persist?: boolean;
}

export async function headless(options: HeadlessOptions = {}) {
	const root = options.reuse?.root ?? fs.realpathSync(tmp("octocode-e2e-behavior-"));
	const cwd = path.join(root, "project");
	const home = path.join(root, "home");
	const outside = path.join(root, "outside");
	if (!options.reuse) {
		for (const dir of [cwd, home, outside]) fs.mkdirSync(dir, { recursive: true });
		fs.mkdirSync(path.join(cwd, ".octocode"), { recursive: true });
		fs.writeFileSync(path.join(cwd, ".octocode", "settings.json"), "{}");
		fs.writeFileSync(path.join(cwd, "app.ts"), "export const answer = 41;\n");
		const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
		git("init", "-q", "-b", "main");
		git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "init");
	}
	options.setup?.({ root, cwd, home, outside });

	// The extension reads the environment when the session starts: change the same object, never replace it.
	resetOctocodeEnv();
	Object.assign(
		process.env,
		{
			HOME: home,
			OCTOCODE_CODING_AGENT_DIR: path.join(root, "agent"),
			OCTOCODE_HOME: path.join(home, ".octocode"),
			OCTOCODE_AGENT_DB: path.join(root, "team.sqlite"),
			OCTOCODE_MCP: "0",
			OCTOCODE_OFFLINE: "1",
		},
		options.env ?? {},
	);
	fs.mkdirSync(path.join(root, "agent"), { recursive: true });
	// A resumed fixture can still have a session writer using the same database.
	await grantFolderWhenReady(cwd, "folder", { source: "command", surface: "cli" });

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
		noContextFiles: !options.resources?.contextFiles,
		...(options.resources?.skillPaths ? { noSkills: true, additionalSkillPaths: options.resources.skillPaths } : {}),
	});
	await resourceLoader.reload();
	const sessionDir = path.join(root, "sessions");
	const { session } = await createTestSession({
		cwd,
		agentDir: path.join(root, "agent"),
		resourceLoader,
		settingsManager,
		sessionManager: options.reuse?.resume
			? SessionManager.open(options.reuse.resume, sessionDir)
			: options.persist
				? SessionManager.create(cwd, sessionDir)
				: SessionManager.inMemory(cwd),
	});
	sessions.push(session);
	await session.bindFeatures({ mode: "json", shutdownHandler: () => undefined } as never);
	await session.setModel(session.modelRuntime.getModel("faux", "faux-1")!);

	const turns: ToolResult[][] = [];
	/** The transcript each request carried, oldest request first (for comparing what two requests share). */
	const contexts: TranscriptContext[] = [];
	/** The stream options (session id, cache key and policy, instruction boundaries) each request carried, as `contexts`. */
	const requestOptions: Array<SimpleStreamOptions | undefined> = [];
	/** Prompts once with scripted replies; returns the tool results each reply saw (the first sees none). */
	const run = async (prompt: string, replies: Array<() => ReturnType<typeof fauxAssistantMessage>>) => {
		const start = turns.length;
		faux.setResponses(
			replies.map((reply): Reply => (context, options) => {
				turns.push(toolResults(context));
				contexts.push(context);
				requestOptions.push(options);
				return reply();
			}),
		);
		await session.prompt(prompt);
		return turns.slice(start);
	};
	/** Compacts now, the summary call answered with `summary`; returns the requests the compaction made. */
	const compact = async (summary: string) => {
		const asked: TranscriptContext[] = [];
		faux.setResponses(
			Array.from({ length: 4 }, (): Reply => (context) => {
				asked.push(context);
				return fauxAssistantMessage(summary);
			}),
		);
		await session.compact();
		return asked;
	};
	/** The permission audit entries this session recorded. */
	const audit = () =>
		session.sessionManager
			.getEntries()
			.flatMap((entry) =>
				entry.type === "custom" && entry.customType === "octocode-permission"
					? [entry.data as { action: string; allowed: boolean; via: string; mode: string }]
					: [],
			);
	return { root, cwd, home, outside, run, compact, session, audit, contexts, requestOptions };
}
