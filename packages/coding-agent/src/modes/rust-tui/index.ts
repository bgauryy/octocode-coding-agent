import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, unlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ApplicationCommand } from "@octocodeai/octocode-contracts";
import { getApplicationPort } from "../../core/application/index.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";

export interface RustTuiOptions {
	inline?: boolean;
	themePath?: string;
}

export function resolveRustTuiBinary(): string | undefined {
	if (process.env.OCTOCODE_RUST_TUI_BIN && existsSync(process.env.OCTOCODE_RUST_TUI_BIN)) {
		return process.env.OCTOCODE_RUST_TUI_BIN;
	}
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let i = 0; i < 7; i++) {
		for (const rel of ["target/release/octocode-tui", "target/debug/octocode-tui"]) {
			const candidate = join(dir, rel);
			if (existsSync(candidate)) return candidate;
		}
		const parent = resolve(dir, "..");
		if (parent === dir) break;
		dir = parent;
	}
	return undefined;
}

/**
 * Runs the out-of-process Rust Ratatui TUI connected to the live `ApplicationService`
 * over a local Unix domain socket using NDJSON frames.
 */
export async function runRustTuiMode(runtime: AgentSessionRuntime, options: RustTuiOptions = {}): Promise<void> {
	const binary = resolveRustTuiBinary();
	if (!binary) {
		throw new Error("Rust TUI binary not found. Build it first with: cargo build -p octocode-tui");
	}
	const socketPath = join(tmpdir(), `octocode-tui-${process.pid}-${randomUUID().slice(0, 8)}.sock`);
	const port = getApplicationPort(runtime.session);

	const server = createServer((socket: Socket) => {
		const connection = port.connect({ sessionId: runtime.session.sessionId });
		let closed = false;

		const sendLine = (payload: unknown) => {
			if (!closed && !socket.destroyed) {
				socket.write(`${JSON.stringify(payload)}\n`);
			}
		};

		// Send host metadata for the Rust TUI welcome banner & footer
		let gitBranch: string | undefined;
		try {
			gitBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
				cwd: runtime.cwd,
				encoding: "utf8",
				timeout: 1000,
			}).trim();
		} catch {
			// Not a git repo or git unavailable
		}
		sendLine({
			type: "host.meta",
			version: process.env.npm_package_version ?? "1.3.0",
			cwd: runtime.cwd,
			gitBranch,
		});

		// Stream ApplicationFrames from Node core -> Rust TUI
		void (async () => {
			try {
				for await (const frame of connection) {
					if (closed) break;
					sendLine(frame);
				}
			} catch {
				// Socket or connection closed during shutdown
			}
		})();

		// Receive ApplicationCommands from Rust TUI -> Node core
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				const line = buffer.slice(0, newline).trim();
				buffer = buffer.slice(newline + 1);
				newline = buffer.indexOf("\n");
				if (!line) continue;

				void handleCommand(line, sendLine);
			}
		});

		const handleCommand = async (line: string, reply: (payload: unknown) => void) => {
			try {
				const parsed = JSON.parse(line) as Record<string, unknown>;
				const action = parsed.action;
				const commandId = typeof parsed.commandId === "string" ? parsed.commandId : randomUUID();
				if (action === "prompt" || action === "steer" || action === "followUp") {
					const cmd: ApplicationCommand = {
						id: commandId,
						sessionId: runtime.session.sessionId,
						action,
						text: String(parsed.text ?? ""),
					};
					await connection.execute(cmd);
					reply({ type: "receipt", ok: true });
				} else if (action === "abort") {
					await runtime.session.abort();
					reply({ type: "receipt", ok: true });
				} else if (action === "answer") {
					const dialogId = String(parsed.dialogId ?? "");
					const choice = typeof parsed.choice === "string" ? parsed.choice : undefined;
					const text = typeof parsed.text === "string" ? parsed.text : undefined;
					const cmd: ApplicationCommand = choice
						? { id: commandId, sessionId: runtime.session.sessionId, action: "answer", dialogId, choice }
						: { id: commandId, sessionId: runtime.session.sessionId, action: "answer", dialogId, text: text ?? "" };
					await connection.execute(cmd);
					reply({ type: "receipt", ok: true });
				} else if (action === "setModel" && typeof parsed.modelId === "string") {
					const provider = typeof parsed.provider === "string" ? parsed.provider : "";
					const cmd: ApplicationCommand = {
						id: commandId,
						sessionId: runtime.session.sessionId,
						action: "setModel",
						provider,
						modelId: parsed.modelId,
					};
					await connection.execute(cmd);
					reply({ type: "receipt", ok: true });
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				reply({ type: "receipt", ok: false, error: message });
			}
		};

		socket.on("close", () => {
			closed = true;
			connection.close();
		});
	});

	await new Promise<void>((resolveListen, rejectListen) => {
		server.once("error", rejectListen);
		server.listen(socketPath, () => {
			server.off("error", rejectListen);
			resolveListen();
		});
	});

	const args = ["--socket", socketPath];
	if (options.inline) args.push("--inline");
	if (options.themePath) args.push("--theme", options.themePath);

	try {
		await new Promise<void>((resolveExit, rejectExit) => {
			const child = spawn(binary, args, { stdio: "inherit" });
			child.once("error", rejectExit);
			child.once("exit", () => resolveExit());
		});
	} finally {
		server.close();
		try {
			if (existsSync(socketPath)) unlinkSync(socketPath);
		} catch {
			// Best-effort socket cleanup
		}
	}
}
