import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { adoptSkillResourceSnapshot, withoutCoordinatorSkills } from "../../../core/skill-resource-snapshot.ts";
import { serializeMcpSessionServers } from "../../../../../mcp/src/api.ts";
import { outputDir, privateDir, sessionOutputDir } from "../../shared/home.ts";
import type { Identity } from "./env.ts";
import { childSession, reportDir } from "./session.ts";
import { PRIVATE_FILE_MODE } from "@octocodeai/octocode-common/file-mode";

/** Private files passed to a child by path; the caller removes them when the child exits. */
export interface ChildResourceFiles {
	shellGroupsFile?: string;
	skillSnapshotFile?: string;
	mcpServersFile?: string;
	parentHeapFile?: string;
}

/** Record ownership only after exclusive creation, before the first byte can fail. */
async function writeHandoff(
	files: ChildResourceFiles,
	key: keyof ChildResourceFiles,
	directory: string,
	prefix: string,
	data: string,
): Promise<void> {
	const file = path.join(directory, `${prefix}-${randomBytes(16).toString("hex")}.json`);
	const handle = await fs.promises.open(file, "wx", PRIVATE_FILE_MODE);
	files[key] = file;
	try {
		await handle.writeFile(data);
	} finally {
		await handle.close();
	}
}

/** Store the result contract and prepare private resources for either child executor. */
export async function prepareChildResourceFilesAsync(identity: Identity): Promise<ChildResourceFiles> {
	const files: ChildResourceFiles = {};
	try {
		if (process.platform !== "win32") {
			files.shellGroupsFile = path.join(
				outputDir("shell-groups"),
				`shell-groups-${randomBytes(16).toString("hex")}.jsonl`,
			);
		}
		if (identity.resultContract) {
			const session = childSession(identity);
			await fs.promises.mkdir(session.dir, { recursive: true, mode: 0o700 });
			const file = path.join(session.dir, "result-schema-v1.json");
			const snapshot = JSON.stringify({
				version: 1,
				schemaHash: identity.resultContract.hash,
				schema: identity.resultContract.schema,
			});
			try {
				await fs.promises.writeFile(file, snapshot, { flag: "wx", mode: PRIVATE_FILE_MODE });
			} catch (error) {
				if (
					(error as NodeJS.ErrnoException).code !== "EEXIST" ||
					(await fs.promises.readFile(file, "utf8")) !== snapshot
				)
					throw new Error("Subagent result schema snapshot could not be persisted unchanged", { cause: error });
			}
		}
		const scratch = () => privateDir(identity.scratch ?? reportDir(identity.id) ?? sessionOutputDir("output"));
		if (identity.skillResources) {
			const snapshot = withoutCoordinatorSkills(identity.skillResources);
			adoptSkillResourceSnapshot(snapshot);
			await writeHandoff(files, "skillSnapshotFile", scratch(), "skills", JSON.stringify(snapshot));
		}
		if (identity.heapHandles?.length) {
			await writeHandoff(files, "parentHeapFile", scratch(), "heap", JSON.stringify(identity.heapHandles));
		}
		const mcpServers = serializeMcpSessionServers(
			identity.mcpServers ?? {},
			identity.mcpStopped,
			identity.mcpOnly,
			identity.mcpNamed,
		);
		if (mcpServers) {
			// Server credentials stay outside the child scratch directory.
			await writeHandoff(files, "mcpServersFile", outputDir("child-credentials"), "mcp-servers", mcpServers);
		}
		return files;
	} catch (error) {
		await removeChildResourceFilesAsync(files);
		throw error;
	}
}

/** Remove temporary handoffs without hiding the child's failure or report. */
export async function removeChildResourceFilesAsync(files: ChildResourceFiles): Promise<void> {
	for (const file of [files.skillSnapshotFile, files.mcpServersFile, files.parentHeapFile, files.shellGroupsFile]) {
		if (!file) continue;
		try {
			await fs.promises.rm(file, { force: true });
		} catch {
			process.stderr.write("Unable to remove a private subagent handoff file\n");
		}
	}
}
