import fs from "node:fs";
import path from "node:path";
import { openDatabase } from "../../../../db/src/api.ts";
import { workspaceFilesDir } from "../../../src/storage/database.ts";

/** A machine file split into workspace files opens only with their folder named (while workspace files are on). */
const workspaceDirOf = (machine: string) => {
	const workspaceDir = workspaceFilesDir(machine);
	return workspaceDir === undefined ? {} : { workspaceDir };
};

const [file, release, workspace] = process.argv.slice(2);
const agent = openDatabase({
	file,
	mirrorFile: `${file}.mirror`,
	archiveDir: path.join(path.dirname(file), "archive"),
	privateParent: false,
	...(workspace ? { workspace } : workspaceDirOf(file)),
});
try {
	agent.transaction(() => {
		process.stdout.write("held\n");
		// A safety stop for a test that never releases, well past the 5 s a patient writer keeps retrying
		// (`PATIENT_BUSY_MS`): a lock that lapsed while the writer still waits would turn its expected busy failure into a race.
		const deadline = Date.now() + 30_000;
		while (!fs.existsSync(release)) {
			if (Date.now() > deadline) throw new Error("Write-lock fixture deadline");
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
	});
} finally {
	agent.close();
}
