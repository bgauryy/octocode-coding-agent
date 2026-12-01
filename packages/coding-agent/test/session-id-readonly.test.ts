import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Args } from "../src/cli/args.ts";
import { ENV_AGENT_DIR } from "../src/config.ts";
import * as sessionStorage from "../src/core/session-manager/storage.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createSessionManager } from "../src/main.ts";

const cliPath = resolve(__dirname, "../src/cli.ts");
// --import takes a module specifier, not a filesystem path.
const sourceResolverUrl = pathToFileURL(resolve(__dirname, "../scripts/source-resolver.ts")).href;
const tempDirs: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function createTempDir(): string {
	// realpath: on macOS tmpdir() is a symlink (/var -> /private/var), but the
	// spawned CLI sees the physical path via process.cwd(). Session cwd
	// filtering compares paths textually, so the fixture must use physical paths.
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "octocode-session-id-readonly-")));
	tempDirs.push(dir);
	return dir;
}

async function runCli(args: string[]): Promise<{ code: number | null; projectDir: string }> {
	const tempRoot = createTempDir();
	const agentDir = join(tempRoot, "agent");
	const projectDir = join(tempRoot, "project");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(projectDir, { recursive: true });

	const code = await new Promise<number | null>((resolvePromise, reject) => {
		const child = spawn(process.execPath, ["--import", sourceResolverUrl, cliPath, ...args], {
			cwd: projectDir,
			env: {
				...process.env,
				[ENV_AGENT_DIR]: agentDir,
				OCTOCODE_OFFLINE: "1",
			},
			stdio: ["ignore", "ignore", "ignore"],
		});
		child.on("error", reject);
		child.on("close", resolvePromise);
	});

	return { code, projectDir };
}

function args(overrides: Partial<Args>): Args {
	return {
		messages: [],
		fileArgs: [],
		unknownFlags: [],
		diagnostics: [],
		...overrides,
	};
}

function persistSession(session: SessionManager, content: string): void {
	session.appendMessage({ role: "user", content, timestamp: Date.now() });
	session.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "persisted" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
}

describe("--session-id", () => {
	it("does not persist a custom ID for metadata commands", async () => {
		const result = await runCli(["--session-id", "read-only-help", "--help"]);

		expect(result.code).toBe(0);
		expect(existsSync(join(result.projectDir, ".octocode", "agent", "sessions"))).toBe(false);
	});

	it("creates missing IDs and reopens existing IDs in process", async () => {
		const tempRoot = createTempDir();
		const projectDir = join(tempRoot, "project");
		const sessionDir = join(tempRoot, "sessions");
		mkdirSync(projectDir, { recursive: true });
		const settingsManager = SettingsManager.inMemory();
		const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

		const readOnly = await createSessionManager(
			args({ sessionId: "read-only", help: true }),
			projectDir,
			sessionDir,
			settingsManager,
		);
		expect(readOnly.getSessionId()).toBe("read-only");
		expect(readOnly.getSessionFile()).toBeUndefined();

		const created = await createSessionManager(
			args({ sessionId: "persisted-id" }),
			projectDir,
			sessionDir,
			settingsManager,
		);
		persistSession(created, "persist me");
		expect(consoleError).toHaveBeenCalledWith(expect.stringContaining("creating a new session"));

		consoleError.mockClear();
		const reopened = await createSessionManager(
			args({ sessionId: "persisted-id" }),
			projectDir,
			sessionDir,
			settingsManager,
		);
		expect(reopened.getSessionFile()).toBe(created.getSessionFile());
		expect(consoleError).not.toHaveBeenCalled();
	});

	it("looks up exact IDs without building full session listings", async () => {
		const tempRoot = createTempDir();
		const projectDir = join(tempRoot, "project");
		const sessionDir = join(tempRoot, "sessions");
		mkdirSync(projectDir, { recursive: true });
		const unrelated = SessionManager.create(projectDir, sessionDir, { id: "unrelated-id" });
		persistSession(unrelated, "large transcript contents must not be loaded");
		const list = vi.spyOn(SessionManager, "list").mockRejectedValue(new Error("unexpected full listing"));
		vi.spyOn(console, "error").mockImplementation(() => {});

		const created = await createSessionManager(
			args({ sessionId: "fresh-id" }),
			projectDir,
			sessionDir,
			SettingsManager.inMemory(),
		);

		expect(created.getSessionId()).toBe("fresh-id");
		expect(list).not.toHaveBeenCalled();
	});

	it("reopens an exact ID from a renamed session file", async () => {
		const tempRoot = createTempDir();
		const projectDir = join(tempRoot, "project");
		const sessionDir = join(tempRoot, "sessions");
		mkdirSync(projectDir, { recursive: true });
		const original = SessionManager.create(projectDir, sessionDir, { id: "renamed-id" });
		persistSession(original, "persist me");
		const renamedPath = join(sessionDir, "imported-session.jsonl");
		renameSync(original.getSessionFile()!, renamedPath);

		const reopened = await createSessionManager(
			args({ sessionId: "renamed-id" }),
			projectDir,
			sessionDir,
			SettingsManager.inMemory(),
		);

		expect(reopened.getSessionFile()).toBe(renamedPath);
	});

	it("filters exact IDs by cwd in a custom session directory", () => {
		const tempRoot = createTempDir();
		const projectA = join(tempRoot, "project-a");
		const projectB = join(tempRoot, "project-b");
		const sessionDir = join(tempRoot, "sessions");
		mkdirSync(projectA, { recursive: true });
		mkdirSync(projectB, { recursive: true });
		const foreign = SessionManager.create(projectB, sessionDir, { id: "foreign-id" });
		persistSession(foreign, "foreign session");

		expect(SessionManager.findById(projectA, "foreign-id", sessionDir)).toBeUndefined();
		expect(SessionManager.findById(projectB, "foreign-id", sessionDir)).toBe(foreign.getSessionFile());
	});

	it("checks files ending with _<id>.jsonl first before scanning other transcripts", () => {
		const tempRoot = createTempDir();
		const projectDir = join(tempRoot, "project");
		const sessionDir = join(tempRoot, "sessions");
		mkdirSync(projectDir, { recursive: true });
		for (let i = 0; i < 10; i++) {
			const other = SessionManager.create(projectDir, sessionDir, { id: `0000-other-${i}` });
			persistSession(other, `other ${i}`);
		}
		const wanted = SessionManager.create(projectDir, sessionDir, { id: "zzzz-target-id" });
		persistSession(wanted, "target session");

		const spy = vi.spyOn(sessionStorage, "readSessionHeaderForDiscovery");
		expect(SessionManager.findById(projectDir, "zzzz-target-id", sessionDir)).toBe(wanted.getSessionFile());
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it("rejects an existing fork target in process", async () => {
		const tempRoot = createTempDir();
		const projectDir = join(tempRoot, "project");
		const sessionDir = join(tempRoot, "sessions");
		mkdirSync(projectDir, { recursive: true });
		const source = SessionManager.create(projectDir, sessionDir, { id: "source-id" });
		persistSession(source, "source");
		const target = SessionManager.create(projectDir, sessionDir, { id: "existing-id" });
		persistSession(target, "target");
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(process, "exit").mockImplementation((code) => {
			throw new Error(`exit:${code}`);
		});

		await expect(
			createSessionManager(
				args({ fork: "source-id", sessionId: "existing-id" }),
				projectDir,
				sessionDir,
				SettingsManager.inMemory(),
			),
		).rejects.toThrow("exit:1");
	});
});
