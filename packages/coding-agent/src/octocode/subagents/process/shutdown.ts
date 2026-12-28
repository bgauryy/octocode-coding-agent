import type { ChildProcess } from "node:child_process";
import { descendantRows } from "../../shared/process-descendants.ts";
import type { ProcessRow } from "../../shared/process-table.ts";
import { stopTree } from "../../shared/process.ts";
import { settleWithin } from "../../shared/util.ts";
import { ABORT_SETTLE_MS } from "./outcome.ts";

interface ShutdownOptions {
	child: ChildProcess;
	abort(): boolean;
	closeInput(): void;
	settled(): boolean;
	settledEvent: Promise<void>;
	exitEvent: Promise<void>;
}

/** Stops work immediately with a held abort, then captures ownership before EOF lets the native child exit. */
export class ChildShutdown {
	private snapshot: Promise<ProcessRow[]> | undefined;
	private readonly options: ShutdownOptions;
	constructor(options: ShutdownOptions) {
		this.options = options;
	}

	private capture(): Promise<ProcessRow[]> {
		return (this.snapshot ??= descendantRows(this.options.child.pid, false, { retryUnavailable: true }));
	}

	async closeInput(): Promise<void> {
		await this.capture();
		this.options.closeInput();
	}

	async hasDescendants(): Promise<boolean> {
		return this.snapshot !== undefined && (await this.snapshot).length > 0;
	}

	async stopTree(graceMs: number): Promise<void> {
		await stopTree(this.options.child.pid, graceMs, await this.capture(), this.options.child);
	}

	async stop(graceMs: number): Promise<void> {
		// Start inspection alongside the abort. Waiting for settlement first can lose a helper
		// when the child exits immediately instead of holding for EOF.
		const snapshot = this.capture();
		if (this.options.abort()) await Promise.all([snapshot, settleWithin(this.options.settledEvent, ABORT_SETTLE_MS)]);
		await this.closeInput();
		if (this.options.settled()) await settleWithin(this.options.exitEvent, graceMs);
		await this.stopTree(graceMs);
	}
}
