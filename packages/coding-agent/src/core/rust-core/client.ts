import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import readline from "node:readline";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { resolveRustCoreBinary } from "./binary.ts";

type ProviderWireApi = "openai-completions" | "openai-responses" | "anthropic-messages" | "google-gemini";

export interface RustModelEndpointConfig {
	readonly api: ProviderWireApi;
	readonly url: string;
	readonly model: string;
	readonly provider?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly maxTokens?: number;
	readonly temperature?: number;
	readonly promptCacheKey?: string;
	readonly cacheRetention?: string;
}

export interface RustToolDeclaration {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	readonly readOnlyHint?: boolean;
}

export interface RustTokenUsage {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly totalTokens: number;
}

type RustAssistantDelta =
	| { readonly kind: "text"; readonly delta: string }
	| { readonly kind: "thinking"; readonly delta: string }
	| { readonly kind: "tool_call_start"; readonly index: number; readonly id: string; readonly name: string }
	| { readonly kind: "tool_call_arguments"; readonly index: number; readonly delta: string };

export type RustAgentLoopEvent =
	| { readonly type: "agent_start"; readonly sessionId: string }
	| { readonly type: "turn_start"; readonly turn: number }
	| { readonly type: "message_start"; readonly turn: number }
	| { readonly type: "message_update"; readonly turn: number; readonly delta: RustAssistantDelta }
	| { readonly type: "message_end"; readonly turn: number; readonly message: Record<string, unknown> }
	| {
			readonly type: "tool_call_early_start";
			readonly call: { readonly id: string; readonly name: string; readonly arguments: Record<string, unknown> };
	  }
	| { readonly type: "tool_call_discarded"; readonly toolCallId: string }
	| {
			readonly type: "tool_execution_start";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly input: Record<string, unknown>;
	  }
	| { readonly type: "tool_execution_update"; readonly toolCallId: string; readonly output: string }
	| {
			readonly type: "tool_execution_end";
			readonly toolCallId: string;
			readonly toolName: string;
			readonly isError: boolean;
			readonly content: string;
			readonly details?: Record<string, unknown>;
	  }
	| { readonly type: "turn_end"; readonly turn: number; readonly usage: RustTokenUsage }
	| { readonly type: "compaction_performed"; readonly entryId: string; readonly tokensBefore: number }
	| {
			readonly type: "agent_settled";
			readonly sessionId: string;
			readonly turns: number;
			readonly usage: RustTokenUsage;
			readonly error?: string;
	  };

export interface InitRustSessionOptions {
	readonly sessionId: string;
	readonly cwd: string;
	readonly sessionDir: string;
	readonly systemPrompt: string;
	readonly endpoint: RustModelEndpointConfig;
	readonly tools?: readonly RustToolDeclaration[];
	readonly earlyStart?: boolean;
	readonly steeringMode?: "all" | "one";
	readonly followUpMode?: "all" | "one";
}

export interface HostApprovalAsk {
	readonly requestId: string;
	readonly toolCallId: string;
	readonly toolName: string;
	readonly input: Record<string, unknown>;
	readonly reason: string;
	readonly executeOnHost: boolean;
}

interface HostApprovalDecision {
	readonly allowed: boolean;
	readonly reason?: string;
	readonly result?: {
		readonly content: string;
		readonly isError?: boolean;
		readonly exposed?: boolean;
	};
}

type HostRpcEventFrame =
	| { readonly type: "session_ready"; readonly sessionId: string; readonly sessionFile: string }
	| { readonly type: "loop_event"; readonly event: RustAgentLoopEvent }
	| ({ readonly type: "approval_ask" } & HostApprovalAsk)
	| { readonly type: "error"; readonly message: string };

export interface RustCoreSessionClientOptions {
	readonly binaryPath?: string;
	readonly shellConcurrency?: number;
	readonly onApprovalAsk?: (ask: HostApprovalAsk) => Promise<HostApprovalDecision> | HostApprovalDecision;
}

/**
 * Node TUI & SDK bridge to `octocode-core rpc`: runs the entire agentic event loop,
 * streaming providers, `FileGuard`, tools, and v3 JSONL sessions in Rust while delivering
 * real-time `RustAgentLoopEvent` deltas to Node UI components.
 */
export class RustCoreSessionClient {
	readonly #binaryPath: string;
	readonly #shellConcurrency: number | undefined;
	readonly #onApprovalAsk: RustCoreSessionClientOptions["onApprovalAsk"];
	readonly #listeners = new Set<(event: RustAgentLoopEvent) => void>();
	#proc: ChildProcessWithoutNullStreams | undefined;
	#readyWaiter:
		| {
				resolve: (info: { sessionId: string; sessionFile: string }) => void;
				reject: (err: Error) => void;
		  }
		| undefined;
	#settledWaiter:
		| {
				resolve: (res: { turns: number; usage: RustTokenUsage; error?: string }) => void;
				reject: (err: Error) => void;
		  }
		| undefined;

	constructor(options: RustCoreSessionClientOptions = {}) {
		const bin = options.binaryPath ?? resolveRustCoreBinary();
		if (!bin) {
			throw new Error("Compiled `octocode-core` binary not found; run `yarn build:rust` first.");
		}
		this.#binaryPath = bin;
		this.#shellConcurrency = options.shellConcurrency;
		this.#onApprovalAsk = options.onApprovalAsk;
	}

	subscribe(listener: (event: RustAgentLoopEvent) => void): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	async initSession(init: InitRustSessionOptions): Promise<{ sessionId: string; sessionFile: string }> {
		this.#ensureSpawned();
		return new Promise((resolve, reject) => {
			if (this.#readyWaiter) {
				reject(new Error("initSession is already pending."));
				return;
			}
			this.#readyWaiter = { resolve, reject };
			try {
				this.#send({
					type: "init_session",
					init: {
						sessionId: init.sessionId,
						cwd: init.cwd,
						sessionDir: init.sessionDir,
						systemPrompt: init.systemPrompt,
						endpoint: init.endpoint,
						tools: init.tools ?? [],
						earlyStart: init.earlyStart ?? true,
						steeringMode: init.steeringMode ?? "all",
						followUpMode: init.followUpMode ?? "all",
					},
				});
			} catch (error) {
				this.#readyWaiter = undefined;
				reject(error);
			}
		});
	}

	prompt(content: string): void {
		this.#send({ type: "prompt", content });
	}

	promptAndWait(content: string): Promise<{ turns: number; usage: RustTokenUsage; error?: string }> {
		return new Promise((resolve, reject) => {
			if (this.#settledWaiter) {
				reject(new Error("A prompt is already awaiting settlement."));
				return;
			}
			this.#settledWaiter = { resolve, reject };
			try {
				this.prompt(content);
			} catch (error) {
				this.#settledWaiter = undefined;
				reject(error);
			}
		});
	}

	steer(content: string): void {
		this.#send({ type: "steer", content });
	}

	followUp(content: string): void {
		this.#send({ type: "follow_up", content });
	}

	abort(): void {
		this.#send({ type: "abort" });
	}

	async close(): Promise<void> {
		const proc = this.#proc;
		if (!proc) return;
		this.#proc = undefined;
		try {
			this.#sendTo(proc, { type: "shutdown" });
			proc.stdin.end();
		} catch {
			// Ignore broken pipe on shutdown
		}
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				proc.kill("SIGKILL");
				resolve();
			}, 1_000);
			timer.unref();
			proc.once("close", () => {
				clearTimeout(timer);
				resolve();
			});
		});
	}

	#ensureSpawned(): void {
		if (this.#proc) return;
		const args = ["rpc"];
		if (this.#shellConcurrency !== undefined) {
			args.push("--shell-concurrency", String(this.#shellConcurrency));
		}
		const proc = spawn(this.#binaryPath, args, {
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.#proc = proc;
		proc.stderr.resume();
		proc.stdin.on("error", () => undefined);

		const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
		rl.on("line", (line) => {
			const trimmed = line.trim();
			if (!trimmed) return;
			let frame: HostRpcEventFrame;
			try {
				frame = JSON.parse(trimmed) as HostRpcEventFrame;
			} catch {
				return;
			}
			try {
				this.#handleFrame(frame);
			} catch {
				// A throwing listener must not break the frame stream.
			}
		});

		proc.once("close", (code) => {
			const err = new Error(`octocode-core rpc exited unexpectedly (code=${code ?? "null"})`);
			this.#readyWaiter?.reject(err);
			this.#readyWaiter = undefined;
			this.#settledWaiter?.reject(err);
			this.#settledWaiter = undefined;
			if (this.#proc === proc) this.#proc = undefined;
		});
	}

	#handleFrame(frame: HostRpcEventFrame): void {
		switch (frame.type) {
			case "session_ready": {
				const waiter = this.#readyWaiter;
				this.#readyWaiter = undefined;
				waiter?.resolve({ sessionId: frame.sessionId, sessionFile: frame.sessionFile });
				return;
			}
			case "loop_event": {
				for (const listener of this.#listeners) {
					try {
						listener(frame.event);
					} catch {
						// Isolate listener failures from the stream and other listeners.
					}
				}
				if (frame.event.type === "agent_settled") {
					const waiter = this.#settledWaiter;
					this.#settledWaiter = undefined;
					waiter?.resolve({
						turns: frame.event.turns,
						usage: frame.event.usage,
						error: frame.event.error,
					});
				}
				return;
			}
			case "approval_ask": {
				void this.#resolveApproval(frame);
				return;
			}
			case "error": {
				const err = new Error(frame.message);
				if (this.#readyWaiter) {
					const waiter = this.#readyWaiter;
					this.#readyWaiter = undefined;
					waiter.reject(err);
				} else if (this.#settledWaiter) {
					const waiter = this.#settledWaiter;
					this.#settledWaiter = undefined;
					waiter.reject(err);
				}
			}
		}
	}

	async #resolveApproval(ask: HostApprovalAsk): Promise<void> {
		if (!this.#onApprovalAsk) {
			this.#send({
				type: "approval_reply",
				requestId: ask.requestId,
				allowed: false,
				reason: "Interactive approval handler is not configured.",
			});
			return;
		}
		try {
			const decision = await this.#onApprovalAsk(ask);
			this.#send({
				type: "approval_reply",
				requestId: ask.requestId,
				allowed: decision.allowed,
				...(decision.reason ? { reason: decision.reason } : {}),
				...(decision.result ? { result: decision.result } : {}),
			});
		} catch (error) {
			this.#send({
				type: "approval_reply",
				requestId: ask.requestId,
				allowed: false,
				reason: errorMessage(error),
			});
		}
	}

	#send(payload: Record<string, unknown>): void {
		if (!this.#proc) throw new Error("octocode-core rpc is not running.");
		this.#sendTo(this.#proc, payload);
	}

	#sendTo(proc: ChildProcessWithoutNullStreams, payload: Record<string, unknown>): void {
		if (proc.stdin.destroyed || proc.stdin.writableEnded) {
			throw new Error("octocode-core rpc stdin is closed.");
		}
		proc.stdin.write(`${JSON.stringify(payload)}\n`);
	}
}
