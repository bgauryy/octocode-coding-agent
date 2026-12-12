import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { SHELL_GROUPS_FILE_ENV } from "../../shared/shell-groups.ts";
import { writeRolePrompt } from "../../native/prompts/role.ts";
import { sessionOutputDir } from "../../shared/home.ts";
import { subagentProcessEnv, writeNonceFile } from "./env.ts";
import { type ChildResourceFiles, removeChildResourceFilesAsync } from "./handoff-files.ts";
import type { ChildRun } from "./run-phase.ts";

export interface ChildHandoff {
	resources: ChildResourceFiles;
	nonce: string;
	nonceFile: string | undefined;
	rolePromptFile: string | undefined;
}

/** Both executors inherit the same paths. Only the base environment differs. */
export function childEnvironment(
	{ profile, identity }: ChildRun,
	base: NodeJS.ProcessEnv,
	{ resources, nonceFile, rolePromptFile }: ChildHandoff,
): NodeJS.ProcessEnv {
	return {
		...subagentProcessEnv(
			profile,
			base,
			identity,
			nonceFile,
			rolePromptFile,
			resources.skillSnapshotFile,
			resources.mcpServersFile,
			resources.parentHeapFile,
		),
		...(resources.shellGroupsFile ? { [SHELL_GROUPS_FILE_ENV]: resources.shellGroupsFile } : {}),
	};
}

/** Takes ownership of resources immediately. A broken teardown must not strand another step. */
export async function prepareChildHandoff(run: ChildRun, resources: ChildResourceFiles) {
	const { identity, profile } = run;
	const cleanup: Array<() => unknown> = [() => removeChildResourceFilesAsync(resources)];
	const drain = async () => {
		for (const step of cleanup.splice(0).reverse()) {
			try {
				await step();
			} catch {
				process.stderr.write("Unable to release a subagent handoff resource\n");
			}
		}
	};
	let releasing: Promise<void> | undefined;
	const release = () => (releasing ??= Promise.resolve().then(drain));
	try {
		if (run.signal?.aborted) throw new Error("Subagent cancelled");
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
		if (run.signal?.aborted) throw new Error("Subagent cancelled");
		return {
			resources,
			rolePromptFile,
			nonce,
			nonceFile,
			release,
			onRelease: (step: () => unknown) => void cleanup.push(step),
		};
	} catch (error) {
		await release();
		throw error;
	}
}
