import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { clipText } from "@octocodeai/octocode-common/clip";
import { recordRecovered } from "./crash-log.ts";
import { SessionWriteError } from "./session-manager/session-io.ts";

/**
 * The one place a host boundary turns a failure into "log it, tell the user, keep going". A boundary is a call from
 * the host into UI or host state (footer, statuses, frames, notices) or a process-level event from UI or feature
 * code. Each recovered error is written to the crash log as `recovered` (`crash-log.ts` owns the file) and shown once
 * as an error notice.
 *
 * Recoverable: failures of UI and host-state calls, feature handlers, and stray rejections from them. They change what
 * the user sees, not what the session stores, so the session can go on. Never recovered: `SessionWriteError` (the
 * session file is the state; going on would lose turns silently). The agent loop reports its own failures as run
 * results, not through these boundaries.
 */

/** What the recovery reports to and how it keeps time; tests replace each. */
export interface RecoveryPorts {
	cwd: string;
	/** Shows the user an error notice; absent or `closed` before the UI is ready and after it is gone: log only. */
	notify?: (message: string) => void;
	closed?: () => boolean;
	sessionFile?: () => string | undefined;
	/** Writes one record; `crash-log.ts`'s by default. Returns whether it was stored. */
	record?: typeof recordRecovered;
	/** Last resort when the log cannot be written; standard error. */
	fallback?: (line: string) => void;
	now?: () => number;
}

/** Repeats of one error inside this window fold into a count. */
const WINDOW_MS = 10_000;
/** Distinct errors shown or logged per window: a storm of different messages cannot flood either. */
const MAX_PER_WINDOW = 10;
const MAX_TRACKED = 100;

interface Seen {
	firstAt: number;
	/** Occurrences since the last shown or logged one. */
	pending: number;
	reported: boolean;
	boundary: string;
	message: string;
	stack: string | null;
}

/** A thrown value as text and stack, whatever it is: an Error, a string, `undefined`, a circular object, a hostile getter. */
export function describeThrown(thrown: unknown): { message: string; stack: string | null } {
	try {
		if (thrown instanceof Error) {
			return {
				message: thrown.message || thrown.name || "Error",
				stack: typeof thrown.stack === "string" ? thrown.stack : null,
			};
		}
		if (typeof thrown === "string") return { message: thrown || "(empty string thrown)", stack: null };
		if (thrown === undefined || thrown === null) return { message: `${String(thrown)} thrown`, stack: null };
		if (typeof thrown === "object") {
			const seen = new WeakSet<object>();
			const text = JSON.stringify(thrown, (_key, value: unknown) => {
				if (typeof value === "bigint") return `${value}n`;
				if (typeof value !== "object" || value === null) return value;
				if (seen.has(value)) return "[Circular]";
				seen.add(value);
				return value;
			});
			return { message: text ?? Object.prototype.toString.call(thrown), stack: null };
		}
		if (
			typeof thrown === "number" ||
			typeof thrown === "boolean" ||
			typeof thrown === "bigint" ||
			typeof thrown === "symbol"
		)
			return { message: String(thrown), stack: null };
		return { message: `a ${typeof thrown} was thrown`, stack: null };
	} catch {
		try {
			return { message: errorMessage(thrown), stack: null };
		} catch {
			return { message: "an error that cannot be described", stack: null };
		}
	}
}

/** Finds a `SessionWriteError` on `thrown` or along its `.cause` chain, guarding against cycles. */
export function findFatalHostError(thrown: unknown): SessionWriteError | undefined {
	const seen = new Set<unknown>();
	let current: unknown = thrown;
	while (typeof current === "object" && current !== null && !seen.has(current)) {
		if (current instanceof SessionWriteError) return current;
		seen.add(current);
		try {
			current = (current as { cause?: unknown }).cause;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** Whether `thrown` makes the session's own state unsafe: it must end the process, not be recovered. */
export function isFatalHostError(thrown: unknown): boolean {
	return findFatalHostError(thrown) !== undefined;
}

export class BoundaryRecovery {
	private readonly ports: RecoveryPorts;
	private readonly seen = new Map<string, Seen>();
	private reporting = false;
	private saying = false;
	private windowStart = 0;
	private inWindow = 0;
	private disposed = false;

	constructor(ports: RecoveryPorts) {
		this.ports = ports;
	}

	/** Runs `work`; its failure is reported at `boundary` and `fallback` returned. Fatal errors are thrown on. */
	guard<T, F = undefined>(boundary: string, work: () => T, fallback?: F): T | F | undefined {
		try {
			return work();
		} catch (error) {
			if (isFatalHostError(error)) throw error;
			this.report(boundary, error);
			return fallback;
		}
	}

	/** Runs async `work`; its sync throw or rejection is reported at `boundary` and `fallback` returned. Fatal errors reject. */
	async guardAsync<T, F = undefined>(
		boundary: string,
		work: () => T | PromiseLike<T>,
		fallback?: F,
	): Promise<T | F | undefined> {
		try {
			return await work();
		} catch (error) {
			if (isFatalHostError(error)) throw error;
			this.report(boundary, error);
			return fallback;
		}
	}

	/** Reports a failure a caller caught itself. Never throws. */
	report(boundary: string, thrown: unknown): void {
		if (this.reporting) {
			this.say(`nested error at ${boundary}: ${describeThrown(thrown).message}`);
			return;
		}
		this.reporting = true;
		try {
			this.record(boundary, thrown);
		} catch (error) {
			this.say(`recovery failed at ${boundary}: ${describeThrown(error).message}`);
		} finally {
			this.reporting = false;
		}
	}

	/** Writes the counts of errors still folded, once the session ends. Never throws. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		try {
			for (const entry of this.seen.values()) if (entry.pending > 0) this.write(entry, entry.pending, false);
		} catch (error) {
			this.say(`recovery failed at dispose: ${describeThrown(error).message}`);
		}
		this.seen.clear();
	}

	private now(): number {
		return (this.ports.now ?? Date.now)();
	}

	private record(boundary: string, thrown: unknown): void {
		const { message, stack } = describeThrown(thrown);
		const now = this.now();
		const key = `${boundary}\0${message}`;
		const known = this.seen.get(key);
		if (known && now - known.firstAt < WINDOW_MS) {
			known.pending++;
			return;
		}
		if (now - this.windowStart >= WINDOW_MS) {
			this.windowStart = now;
			this.inWindow = 0;
		}
		const entry: Seen = {
			firstAt: now,
			pending: 0,
			reported: known?.reported ?? false,
			boundary,
			message,
			stack,
		};
		const folded = (known?.pending ?? 0) + 1;
		if (this.inWindow >= MAX_PER_WINDOW) {
			// Over the limit: counted, shown with the next free slot.
			entry.firstAt = known?.firstAt ?? now;
			entry.pending = folded;
			this.remember(key, entry);
			return;
		}
		this.inWindow++;
		entry.reported = true;
		this.remember(key, entry);
		this.write(entry, folded, true);
	}

	private remember(key: string, entry: Seen): void {
		this.seen.delete(key);
		this.seen.set(key, entry);
		if (this.seen.size > MAX_TRACKED) {
			const oldest = this.seen.keys().next().value;
			if (oldest !== undefined) {
				const evicted = this.seen.get(oldest);
				this.seen.delete(oldest);
				if (evicted && (evicted.reported ? evicted.pending > 0 : evicted.pending > 1)) {
					this.write(evicted, evicted.pending, false);
				}
			}
		}
	}

	private write(entry: Seen, count: number, show: boolean): void {
		const record = this.ports.record ?? recordRecovered;
		const sessionFile = this.ports.sessionFile?.();
		const stored = record({
			boundary: entry.boundary,
			message: entry.message,
			stack: entry.stack,
			count,
			...(sessionFile ? { sessionFile } : {}),
			cwd: this.ports.cwd,
		});
		const times = count > 1 ? ` (${count} times)` : "";
		const first = clipText(entry.message.split(/\r?\n/, 1)[0] ?? "", 300);
		if (!stored)
			this.say(`recovered error at ${entry.boundary}${times}: ${first} (the crash log could not be written)`);
		if (!show || !this.ports.notify || this.ports.closed?.()) return;
		const where = stored ? " Logged for a fix." : "";
		try {
			this.ports.notify(`Recovered from an error in ${entry.boundary}${times}: ${first}.${where}`);
		} catch (error) {
			this.say(`notice failed at ${entry.boundary}: ${describeThrown(error).message}`);
		}
	}

	private say(line: string): void {
		if (this.saying) {
			try {
				process.stderr.write(`octocode: ${line}\n`);
			} catch {
				// Nothing is left to tell.
			}
			return;
		}
		this.saying = true;
		try {
			(this.ports.fallback ?? ((text) => process.stderr.write(`octocode: ${text}\n`)))(line);
		} catch {
			try {
				process.stderr.write(`octocode: ${line}\n`);
			} catch {
				// Nothing is left to tell.
			}
		} finally {
			this.saying = false;
		}
	}
}
