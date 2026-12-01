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

/** Store a result contract and prepare the skill/MCP handoffs before spawning the child. */
export function prepareChildResourceFiles(identity: Identity): ChildResourceFiles {
	const files: ChildResourceFiles = {};
	try {
		// Each launch owns its shell ledger even if the caller's optional report folder is unavailable.
		if (process.platform !== "win32") {
			files.shellGroupsFile = path.join(
				outputDir("shell-groups"),
				`shell-groups-${randomBytes(16).toString("hex")}.jsonl`,
			);
		}
		if (identity.resultContract) {
			const session = childSession(identity);
			fs.mkdirSync(session.dir, { recursive: true, mode: 0o700 });
			const file = path.join(session.dir, "result-schema-v1.json");
			const snapshot = JSON.stringify({
				version: 1,
				schemaHash: identity.resultContract.hash,
				schema: identity.resultContract.schema,
			});
			try {
				fs.writeFileSync(file, snapshot, { flag: "wx", mode: PRIVATE_FILE_MODE });
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST" || fs.readFileSync(file, "utf8") !== snapshot)
					throw new Error("Subagent result schema snapshot could not be persisted unchanged", { cause: error });
			}
		}
		if (identity.skillResources) {
			const skillResources = withoutCoordinatorSkills(identity.skillResources);
			adoptSkillResourceSnapshot(skillResources);
			const directory = privateDir(identity.scratch ?? reportDir(identity.id) ?? sessionOutputDir("output"));
			const file = path.join(directory, `skills-${randomBytes(16).toString("hex")}.json`);
			const fd = fs.openSync(file, "wx", PRIVATE_FILE_MODE);
			files.skillSnapshotFile = file;
			try {
				fs.writeFileSync(fd, JSON.stringify(skillResources));
			} finally {
				fs.closeSync(fd);
			}
		}
		if (identity.heapHandles?.length) {
			const directory = privateDir(identity.scratch ?? reportDir(identity.id) ?? sessionOutputDir("output"));
			const file = path.join(directory, `heap-${randomBytes(16).toString("hex")}.json`);
			const fd = fs.openSync(file, "wx", PRIVATE_FILE_MODE);
			files.parentHeapFile = file;
			try {
				fs.writeFileSync(fd, JSON.stringify(identity.heapHandles));
			} finally {
				fs.closeSync(fd);
			}
		}
		const mcpServers = serializeMcpSessionServers(
			identity.mcpServers ?? {},
			identity.mcpStopped,
			identity.mcpOnly,
			identity.mcpNamed,
		);
		if (mcpServers) {
			// Server env and headers may hold credentials the user entered: an owner-only file, removed when the run ends.
			const directory = outputDir("child-credentials");
			const file = path.join(directory, `mcp-servers-${randomBytes(16).toString("hex")}.json`);
			const fd = fs.openSync(file, "wx", PRIVATE_FILE_MODE);
			files.mcpServersFile = file;
			try {
				fs.writeFileSync(fd, mcpServers);
			} finally {
				fs.closeSync(fd);
			}
		}
		return files;
	} catch (error) {
		// Creation may fail after a previous private handoff was written. The caller has no paths until we return.
		removeChildResourceFiles(files);
		throw error;
	}
}

/** Async variant of `prepareChildResourceFiles` to avoid blocking the TUI event loop on subagent spawn. */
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
		if (identity.skillResources) {
			const skillResources = withoutCoordinatorSkills(identity.skillResources);
			adoptSkillResourceSnapshot(skillResources);
			const directory = privateDir(identity.scratch ?? reportDir(identity.id) ?? sessionOutputDir("output"));
			const file = path.join(directory, `skills-${randomBytes(16).toString("hex")}.json`);
			files.skillSnapshotFile = file;
			await fs.promises.writeFile(file, JSON.stringify(skillResources), { flag: "wx", mode: PRIVATE_FILE_MODE });
		}
		if (identity.heapHandles?.length) {
			const directory = privateDir(identity.scratch ?? reportDir(identity.id) ?? sessionOutputDir("output"));
			const file = path.join(directory, `heap-${randomBytes(16).toString("hex")}.json`);
			files.parentHeapFile = file;
			await fs.promises.writeFile(file, JSON.stringify(identity.heapHandles), { flag: "wx", mode: PRIVATE_FILE_MODE });
		}
		const mcpServers = serializeMcpSessionServers(
			identity.mcpServers ?? {},
			identity.mcpStopped,
			identity.mcpOnly,
			identity.mcpNamed,
		);
		if (mcpServers) {
			const directory = outputDir("child-credentials");
			const file = path.join(directory, `mcp-servers-${randomBytes(16).toString("hex")}.json`);
			files.mcpServersFile = file;
			await fs.promises.writeFile(file, mcpServers, { flag: "wx", mode: PRIVATE_FILE_MODE });
		}
		return files;
	} catch (error) {
		await removeChildResourceFilesAsync(files);
		throw error;
	}
}

/** Async variant of `removeChildResourceFiles` to avoid blocking the TUI event loop on subagent exit. */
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

/** Remove temporary handoffs without hiding the child's original failure or report. */
export function removeChildResourceFiles(files: ChildResourceFiles): void {
	for (const file of [files.skillSnapshotFile, files.mcpServersFile, files.parentHeapFile, files.shellGroupsFile]) {
		if (!file) continue;
		try {
			fs.rmSync(file, { force: true });
		} catch {
			process.stderr.write("Unable to remove a private subagent handoff file\n");
		}
	}
}
