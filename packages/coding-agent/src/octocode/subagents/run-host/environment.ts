import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { SHELL_GROUPS_FILE_ENV } from "../../shared/shell-groups.ts";
import type { ChildRunBinding } from "../../../core/rust-core/child-run.ts";
import { writeRolePrompt } from "../../native/prompts/role.ts";
import { sessionOutputDir } from "../../shared/home.ts";
import {
	type ChildResourceFiles,
	prepareChildResourceFilesAsync,
	removeChildResourceFilesAsync,
} from "../process/handoff-files.ts";
import { subagentProcessEnv, writeNonceFile } from "../process/env.ts";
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
	const { profile, identity } = run;
	const parentEnv = parent.env ?? outsideRunEnv(() => ({ ...process.env }));
	const cleanup: Array<() => unknown> = [];
	const release = async (): Promise<void> => {
		for (const step of cleanup.splice(0).reverse()) await Promise.resolve(step()).catch(() => undefined);
	};
	try {
		const resources: ChildResourceFiles = await outsideRunEnv(() => prepareChildResourceFilesAsync(identity));
		cleanup.push(() => removeChildResourceFilesAsync(resources));
		const rolePromptFile = profile?.prompt ? writeRolePrompt(profile.prompt, sessionOutputDir("output")) : undefined;
		const nonce = randomBytes(16).toString("hex");
		const nonceFile = writeNonceFile(nonce, identity.id);
		if (nonceFile) cleanup.push(() => fs.promises.rm(nonceFile, { force: true }));
		const vouched = nonceFile ? run.host?.vouch?.(identity.id, nonce) : undefined;
		if (vouched) cleanup.push(vouched);
		if (!nonceFile)
			run.host?.permission.relayNote(
				identity.id,
				"no secret file could be written for this subagent: its audit entries and permission headers are not accepted, and the user's messages to it are not signed",
			);
		const env = {
			...subagentProcessEnv(
				profile,
				parentEnv,
				identity,
				nonceFile,
				rolePromptFile,
				resources.skillSnapshotFile,
				resources.mcpServersFile,
				resources.parentHeapFile,
			),
			...(resources.shellGroupsFile ? { [SHELL_GROUPS_FILE_ENV]: resources.shellGroupsFile } : {}),
		};
		return {
			scope: createRunScope(env, binding),
			nonce,
			signed: nonceFile !== undefined,
			onRelease: (step) => void cleanup.push(step),
			release,
		};
	} catch (error) {
		await release();
		throw error;
	}
}
