import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { errorMessage, isRecord } from "@octocodeai/octocode-contracts/guards";
import { PARENT_PID_ENV } from "@octocodeai/octocode-common/env";
import { psFields } from "@octocodeai/octocode-common/process-start";

/**
 * A headless Chrome outlives the browser subagent that opened it, so that a follow-up can reuse it, and a subagent that
 * failed, was stopped or simply did not call `cleanup` leaves it running. The preset explicitly gives browser lifetime to the host; MCP shutdown
 * still stops its engines and workers. The record of each Chrome Octocode started names the session it belongs to,
 * the top session of the process tree (a subagent's parent, else this process), and that session stops the ones it still
 * owns when it shuts down. A visible Chrome stays: it is a window the user may be using. A session killed outright runs
 * no shutdown; `/processes` lists what it left.
 */

/** Where the package keeps the isolated profile and session of the Chrome on a port, under the workspace. */
export const browserStateDir = (cwd: string): string =>
	join(cwd, ".octocode", "octocode-browser-tools", "tmp", "browser-state");

const RECORD = /^octocode-proxy-(\d+)\.json$/;
const proxyRecord = (cwd: string, port: string): string => join(browserStateDir(cwd), `octocode-proxy-${port}.json`);

const readJson = (file: string): Record<string, unknown> | undefined => {
	try {
		const value: unknown = JSON.parse(readFileSync(file, "utf8"));
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
};

/** The session a browser opened in this process belongs to: `PARENT_PID_ENV` holds the parent's pid, then its start time. */
function browserOwner(env: NodeJS.ProcessEnv = process.env): number {
	const parent = Number.parseInt(env[PARENT_PID_ENV]?.trim().split(" ")[0] ?? "", 10);
	return Number.isInteger(parent) && parent > 0 ? parent : process.pid;
}

/** The proxy port Octocode gave the Chrome on CDP `port`, recorded when it started that Chrome. */
export function recordedProxyPort(cwd: string, port: string): number | undefined {
	const value = readJson(proxyRecord(cwd, port))?.proxyPort;
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value < 65536 ? value : undefined;
}

/** The sessions a record names as users of its Chrome (a record from before sessions shared a Chrome names one `owner`). */
function recordOwners(record: Record<string, unknown> | undefined): number[] {
	const listed = Array.isArray(record?.owners) ? record.owners : [record?.owner];
	return listed.filter((pid): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 0);
}

/**
 * Records the Chrome's proxy port and that this process's session uses it. A session that reuses a Chrome joins the
 * sessions still running that already use it, so one's exit does not stop the Chrome under the others.
 */
export function recordBrowser(cwd: string, port: string, proxyPort: number): void {
	mkdirSync(browserStateDir(cwd), { recursive: true });
	const self = browserOwner();
	const others = recordOwners(readJson(proxyRecord(cwd, port))).filter((pid) => pid !== self && running(pid));
	writeFileSync(proxyRecord(cwd, port), JSON.stringify({ proxyPort, owners: [...others, self] }), { mode: 0o600 });
}

const running = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

/** Whether `pid` is still the Chrome on this CDP port, not a process that took over its number; unknown counts as no. */
async function isChromeOn(pid: number, port: string): Promise<boolean> {
	return ((await askPs(pid, "command=")) ?? "").includes(`--remote-debugging-port=${port}`);
}

/** `ps` of one process without holding the event loop; undefined when it cannot say (no process, a timeout). */
const askPs = (pid: number, fields: string): Promise<string | undefined> =>
	psFields(pid, fields).catch(() => undefined);

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function exited(pid: number, ms: number): Promise<boolean> {
	for (let waited = 0; waited < ms && running(pid); waited += 50) await pause(50);
	return !running(pid);
}

/** Whether `pid` leads its own process group, as a Chrome started detached does, so its renderers and GPU helper share it. */
async function leadsGroup(pid: number): Promise<boolean> {
	return (await askPs(pid, "pgid="))?.trim() === String(pid);
}

/** Ends the Chrome and, when it leads a group, its helpers; waits (bounded) after SIGTERM and again after SIGKILL. */
async function stopChrome(pid: number): Promise<void> {
	const target = process.platform !== "win32" && (await leadsGroup(pid)) ? -pid : pid;
	const signal = (name: NodeJS.Signals): void => {
		try {
			process.kill(target, name);
		} catch {
			// Already gone.
		}
	};
	signal("SIGTERM");
	if (await exited(pid, 3000)) {
		// The leader left, but a helper may still hold the profile: end the rest of the group.
		if (target < 0) signal("SIGKILL");
		return;
	}
	signal("SIGKILL");
	if (!(await exited(pid, 2000))) throw new Error(`Chrome process ${pid} did not exit after SIGKILL`);
}

/** Removes a profile directory, retrying while a helper that is still exiting holds files in it. */
function removeProfile(dir: string): void {
	rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/**
 * Stops the headless Chromes this session owns under `cwd` and removes their state, as `cleanup` would. Never throws: a
 * Chrome that will not stop or a profile that cannot be removed goes to `report` (stderr by default), and its record stays.
 */
export async function stopOwnedBrowsers(
	cwd: string,
	report: (message: string) => void = (message) => process.stderr.write(`${message}\n`),
): Promise<void> {
	let files: string[];
	try {
		files = readdirSync(browserStateDir(cwd));
	} catch {
		return;
	}
	for (const file of files) {
		const port = RECORD.exec(file)?.[1];
		if (!port) continue;
		const recordFile = join(browserStateDir(cwd), file);
		const record = readJson(recordFile);
		const owners = recordOwners(record);
		if (!owners.includes(process.pid)) continue;
		const remaining = owners.filter((pid) => pid !== process.pid && running(pid));
		if (remaining.length > 0) {
			// Another running session still uses this Chrome: leave it and drop only this session's claim.
			writeFileSync(recordFile, JSON.stringify({ proxyPort: record?.proxyPort, owners: remaining }), { mode: 0o600 });
			continue;
		}
		const sessionFile = join(browserStateDir(cwd), `cdp-session-${port}.json`);
		// The browser package may already have cleaned up its session during shutdown.
		if (!existsSync(sessionFile)) {
			rmSync(recordFile, { force: true });
			continue;
		}
		const session = readJson(sessionFile);
		if (session?.headless !== true || session.isolated !== true || typeof session.pid !== "number") continue;
		try {
			if (await isChromeOn(session.pid, port)) await stopChrome(session.pid);
			if (typeof session.profileDir === "string") removeProfile(session.profileDir);
			rmSync(join(browserStateDir(cwd), `cdp-session-meta-${port}.json`), { force: true });
			rmSync(join(browserStateDir(cwd), `session-tmp-${port}.json`), { force: true });
			rmSync(sessionFile, { force: true });
			rmSync(recordFile, { force: true });
		} catch (error) {
			// Shutdown goes on: the Chrome stays listed in `/processes`, and `cleanup` still reaches it.
			report(`Could not stop or clean up the headless Chrome on port ${port}: ${errorMessage(error)}`);
		}
	}
}
