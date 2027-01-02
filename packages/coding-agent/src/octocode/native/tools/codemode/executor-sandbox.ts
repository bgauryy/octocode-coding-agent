/**
 * The operating-system sandbox of the `codemode` executor: Seatbelt (`sandbox-exec`) on macOS, bubblewrap (`bwrap`) on
 * Linux. The executor needs no writes, no network and no other program, so the rules are fixed and closed by default. It
 * reads system files and its own install (`readable`), never the home folder, the workspace or a credential path:
 * scripts read files through the host, which checks each path, so an escape from Wasm finds neither the user's files nor
 * a way out.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findOnPath } from "@octocodeai/octocode-common/find-on-path";
import { isUnderPath } from "@octocodeai/octocode-common/paths";
import { workspaceRoot } from "../../../../utils/git-repository.ts";
import { credentialPaths } from "../../../permission/credential-paths.ts";

/** The program and arguments that run the executor inside the sandbox. */
export interface ExecutorLaunch {
	file: string;
	args: string[];
}

/** What the executor may not read, and what it may read inside that; `credentials` stay closed even there. */
interface ExecutorReads {
	closed: string[];
	readable: string[];
	credentials: string[];
}

const SEATBELT = "/usr/bin/sandbox-exec";

/** Linux folders that hold other programs' Unix sockets, which a network namespace does not close. */
const SOCKET_FOLDERS = ["/run", "/tmp", "/var/tmp"];

const real = (file: string): string => {
	try {
		return fs.realpathSync(file);
	} catch {
		return path.resolve(file);
	}
};

/** Whether this host can sandbox the executor: macOS, or Linux with bubblewrap installed. */
export const executorSandboxAvailable = (): boolean =>
	process.platform === "darwin" || (process.platform === "linux" && findOnPath("bwrap") !== undefined);

/**
 * The home folder and the session's workspace are closed. A workspace that holds the executor's own files (a source
 * checkout) is not closed by itself, since the executor could not start; under the home folder it stays closed but for
 * `readable`.
 */
function executorReads(cwd: string, readable: readonly string[]): ExecutorReads {
	const folder = real(cwd);
	const root = workspaceRoot(folder) ?? folder;
	const own = [...new Set(readable.map(real))];
	const holdsExecutor = own.some((dir) => isUnderPath(dir, root) || isUnderPath(root, dir));
	return {
		closed: [...new Set([os.homedir(), real(os.homedir()), ...(holdsExecutor ? [] : [root])])],
		readable: own,
		credentials: credentialPaths(),
	};
}

/** Every folder above `file`: Node resolves its files' real paths, which reads the metadata of each. */
function ancestors(file: string): string[] {
	const above: string[] = [];
	for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) above.push(dir);
	return above;
}

/** The Seatbelt profile; a later rule wins over an earlier one. `program` is the only program it may run. */
function seatbeltProfile(program: string, { closed, readable, credentials }: ExecutorReads): string {
	const rule = (action: string, filter: string, paths: readonly string[]): string[] =>
		paths.length === 0 ? [] : [`(${action} ${paths.map((entry) => `(${filter} ${JSON.stringify(entry)})`).join(" ")})`];
	return [
		"(version 1)",
		"(deny default)",
		"(allow sysctl-read)",
		...rule("allow process-exec", "literal", [...new Set([program, real(program)])]),
		...rule("allow file-write-data", "literal", ["/dev/null"]),
		"(allow file-read*)",
		...rule("deny file-read*", "subpath", closed),
		...rule("allow file-read-metadata", "literal", [...new Set(readable.flatMap(ancestors))]),
		...rule("allow file-read*", "subpath", readable),
		...rule("deny file-read*", "subpath", credentials),
	].join("\n");
}

/**
 * bubblewrap's arguments before the command: the filesystem read-only, every namespace unshared (so no network), and an
 * empty read-only folder over each closed one, with `readable` bound back inside it.
 */
function bubblewrapArgs({ closed, readable, credentials }: ExecutorReads): string[] {
	const folders = [...new Set([...SOCKET_FOLDERS, ...closed].filter((dir) => fs.existsSync(dir)).map(real))];
	const masks = folders.filter((dir) => !folders.some((other) => other !== dir && isUnderPath(dir, other)));
	const hidden = [...new Set(credentials.filter((file) => fs.existsSync(file)).map(real))].filter(
		(file) => !masks.some((dir) => isUnderPath(file, dir)) || readable.some((dir) => isUnderPath(file, dir)),
	);
	return [
		"--die-with-parent",
		"--unshare-all",
		"--cap-drop",
		"ALL",
		"--ro-bind",
		"/",
		"/",
		"--dev",
		"/dev",
		"--proc",
		"/proc",
		...masks.flatMap((dir) => ["--tmpfs", dir]),
		...readable.flatMap((dir) => ["--ro-bind", dir, dir]),
		...hidden.flatMap((file) =>
			fs.statSync(file).isDirectory() ? ["--tmpfs", file, "--remount-ro", file] : ["--ro-bind", "/dev/null", file],
		),
		...masks.flatMap((dir) => ["--remount-ro", dir]),
	];
}

/**
 * The launch that runs `command` (a program and its arguments) as the executor of a session working in `cwd`. Throws
 * where the host has no sandbox: the executor never runs without one. A sandbox that then refuses to start ends the
 * process, and its message reaches the caller through the executor's standard error.
 */
export function executorLaunch(
	command: readonly [string, ...string[]],
	cwd: string,
	readable: readonly string[],
): ExecutorLaunch {
	const reads = executorReads(cwd, readable);
	if (process.platform === "darwin")
		return { file: SEATBELT, args: ["-p", seatbeltProfile(command[0], reads), "--", ...command] };
	const bwrap = process.platform === "linux" ? findOnPath("bwrap") : undefined;
	if (!bwrap)
		throw new Error(
			"codemode needs an operating-system sandbox: macOS, or Linux with bubblewrap (install the `bubblewrap` package)",
		);
	return { file: bwrap, args: [...bubblewrapArgs(reads), "--", ...command] };
}
