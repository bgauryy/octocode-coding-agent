import { childEnvironment, prepareChildHandoff } from "../process/child-handoff.ts";
import { prepareChildResourceFilesAsync } from "../process/handoff-files.ts";
import type { ChildRunBinding } from "../../../core/rust-core/child-run.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { createRunScope } from "./run-scope.ts";
import { type EnvScope } from "../../shared/scoped-env.ts";
import { outsideRunEnv } from "./outside-run.ts";
import type { RunHostParent } from "./session.ts";

/** What a child run needs around its session, as a process child is given it: its environment, handoff files and secret. */
export interface RunEnvironment {
	/** The child's code runs inside `scope.run`; `scope.env` is what it sees as `process.env`. */
	readonly scope: EnvScope;
	/** The secret its permission module signs headers with; the parent's relay verifies them against it. */
	readonly nonce: string;
	/** Whether the secret could be written where the child reads it: without a file nothing the child sends can carry it. */
	readonly signed: boolean;
	/** Runs `step` when the environment is released, before what was registered earlier. */
	onRelease(step: () => unknown): void;
	/** Releases everything the environment made, newest first. Never rejects. */
	release(): Promise<void>;
}

/**
 * The environment of one child run: the handoff files, the role prompt and the secret file a process child reads at
 * start, the `process.env` it composes from them (`subagentProcessEnv`), and the per-run scope its code runs in
 * (`createRunScope`: environment, MCP state, sandboxes, input origin and, with a `binding`, its runs in the runtime).
 */
export async function prepareRunEnvironment(
	run: ChildRun,
	parent: RunHostParent,
	binding?: ChildRunBinding,
): Promise<RunEnvironment> {
	const parentEnv = parent.env ?? outsideRunEnv(() => ({ ...process.env }));
	const resources = await outsideRunEnv(() => prepareChildResourceFilesAsync(run.identity));
	const handoff = await prepareChildHandoff(run, resources);
	try {
		return {
			scope: createRunScope(childEnvironment(run, parentEnv, handoff), binding),
			nonce: handoff.nonce,
			signed: handoff.nonceFile !== undefined,
			onRelease: handoff.onRelease,
			release: handoff.release,
		};
	} catch (error) {
		await handoff.release();
		throw error;
	}
}
