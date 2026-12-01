import { execFile } from "node:child_process";

export type MultiplexerId = "tmux" | "screen" | "zellij";

const SLOW_QUERY_TIMEOUT_MS = 2000;
const QUERY_TIMEOUT_MS = 500;
const ASYNC_TIMEOUT_MS = 5000;

/** Session markers first (TMUX, STY, ZELLIJ), then the TERM prefix (tmux*, screen*). */
export function detectMultiplexer(env: NodeJS.ProcessEnv = process.env): MultiplexerId | null {
	if (env.TMUX) return "tmux";
	if (env.STY) return "screen";
	if (env.ZELLIJ !== undefined) return "zellij";
	const term = env.TERM?.toLowerCase() ?? "";
	if (term.startsWith("tmux")) return "tmux";
	if (term.startsWith("screen")) return "screen";
	return null;
}

/** True only with a live tmux session marker (`TMUX`); `TERM` alone is not a session. */
export function hasTmuxSession(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.TMUX);
}

/** DCS passthrough envelope: `ESC P tmux; <payload with ESC doubled> ESC \`. */
export function wrapTmuxPassthrough(payload: string): string {
	return `\x1bPtmux;${payload.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;
}

const caches = {
	passthrough: new Map<string, boolean>(),
	names: new Map<string, readonly string[]>(),
	features: new Map<string, readonly string[]>(),
};

/** How long "no client attached" is believed before tmux is asked again. */
const NO_CLIENT_TTL_MS = 30_000;
/** When each pane last had no attached client (`tmuxClientTerminalNames`). */
const noClientAt = new Map<string, number>();

/** Bumped by every reset: a query that started before one must not write its answer into the cleared caches. */
let generation = 0;

/**
 * Clears every cached tmux answer (tests). Queries in flight are dropped, not kept; the promise settles once they have
 * finished, so a caller can check that none of them wrote an answer.
 */
export function resetMultiplexerCache(): Promise<void> {
	generation++;
	for (const cache of Object.values(caches)) cache.clear();
	noClientAt.clear();
	const dropped = [...pending.values()];
	pending.clear();
	return Promise.allSettled(dropped).then(() => undefined);
}

/** The pane `env` runs in (`TMUX_PANE`, which tmux sets in every pane), or undefined when it names none. */
export function paneTarget(env: NodeJS.ProcessEnv = process.env): string | undefined {
	return env.TMUX_PANE || undefined;
}

/** `-t <pane>` for a tmux command that acts on this pane's session; nothing without a pane. */
function paneTargetArgs(env: NodeJS.ProcessEnv): string[] {
	const pane = paneTarget(env);
	return pane ? ["-t", pane] : [];
}

function cacheKey(env: NodeJS.ProcessEnv): string {
	return `${env.TMUX ?? ""}\0${paneTarget(env) ?? ""}`;
}

function childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	return env === process.env ? process.env : { ...process.env, ...pick(env, ["TMUX", "TMUX_PANE"]) };
}

export type TmuxExecOptions = {
	cwd?: string;
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeoutMs?: number;
};

/**
 * Runs tmux and resolves its stdout without blocking. Rejects with `tmux failed: <stderr>` (the abort reason when
 * `signal` fired). This is the one asynchronous spawn; launches and queries share it.
 */
export function tmuxExec(args: readonly string[], options: TmuxExecOptions = {}): Promise<string> {
	const { cwd, env, signal, timeoutMs = ASYNC_TIMEOUT_MS } = options;
	return new Promise((resolve, reject) => {
		execFile(
			"tmux",
			[...args],
			{ ...(cwd === undefined ? {} : { cwd }), ...(env ? { env } : {}), signal, timeout: timeoutMs, encoding: "utf8" },
			(error, stdout, stderr) => {
				if (!error) return resolve(stdout);
				if (signal?.aborted) return reject(signal.reason ?? error);
				reject(new Error(`tmux failed: ${stderr.trim() || error.message}`));
			},
		);
	});
}

/** `tmuxExec` for queries: sanitised env, short timeout, undefined instead of a rejection. */
function tmuxQueryAsync(
	args: readonly string[],
	env: NodeJS.ProcessEnv,
	timeoutMs = QUERY_TIMEOUT_MS,
): Promise<string | undefined> {
	return tmuxExec(args, { env: childEnv(env), timeoutMs }).catch(() => undefined);
}

function pick(env: NodeJS.ProcessEnv, keys: string[]): NodeJS.ProcessEnv {
	const picked: NodeJS.ProcessEnv = {};
	for (const key of keys) if (env[key] !== undefined) picked[key] = env[key];
	return picked;
}

const pending = new Map<string, Promise<void>>();

/**
 * The cached answer, or `fallback` while it is unknown. A miss starts one background query (never a blocking one) so
 * a later call finds the answer; `primeTmuxCaches` awaits the same queries at startup.
 */
function peek<T>(
	name: string,
	cache: Map<string, T>,
	env: NodeJS.ProcessEnv,
	fallback: T,
	fill: () => Promise<void>,
): T {
	const key = cacheKey(env);
	const hit = cache.get(key);
	if (hit !== undefined) return hit;
	void startFill(`${name}\0${key}`, fill);
	return fallback;
}

function startFill(id: string, fill: () => Promise<void>): Promise<void> {
	let running = pending.get(id);
	if (!running) {
		const started: Promise<void> = fill().finally(() => {
			if (pending.get(id) === started) pending.delete(id);
		});
		running = started;
		pending.set(id, running);
	}
	return running;
}

function fillPassthrough(env: NodeJS.ProcessEnv): Promise<void> {
	const started = generation;
	return tmuxQueryAsync(["show-options", "-Apqv", ...paneTargetArgs(env), "allow-passthrough"], env).then((out) => {
		if (started !== generation) return;
		const value = out?.trim().toLowerCase();
		caches.passthrough.set(cacheKey(env), value !== undefined && (value === "" || value === "on" || value === "all"));
	});
}

/**
 * Whether the pane lets escape sequences through tmux's DCS passthrough. tmux before 3.3 has no such option and prints
 * nothing, and passes them through; any other failure counts as not allowed. Never blocks: false until the background
 * query (or `primeTmuxCaches`) has answered.
 */
export function tmuxPaneAllowsPassthrough(env: NodeJS.ProcessEnv = process.env): boolean {
	return peek("passthrough", caches.passthrough, env, false, () => fillPassthrough(env));
}

/** `tmuxPaneAllowsPassthrough` for an async caller: waits for the query on a cold cache instead of guessing. */
export async function tmuxPaneAllowsPassthroughAsync(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
	const key = cacheKey(env);
	if (!caches.passthrough.has(key)) await startFill(`passthrough\0${key}`, () => fillPassthrough(env));
	return caches.passthrough.get(key) ?? false;
}

/** `Name 1.2` or `name(1.2)` to `name`. */
function terminalName(termtype: string): string {
	return termtype.trim().split(/[\s(]/)[0]?.toLowerCase() ?? "";
}

function fillClientNames(env: NodeJS.ProcessEnv): Promise<void> {
	const key = cacheKey(env);
	const started = generation;
	return tmuxQueryAsync(
		["display-message", "-p", "#{client_termtype}\t#{client_termname}"],
		env,
		SLOW_QUERY_TIMEOUT_MS,
	).then((out) => {
		if (started !== generation) return;
		const [termtype = "", termname = ""] = (out ?? "").replace(/\r?\n$/, "").split("\t");
		const names =
			out === undefined ? [] : [...new Set([terminalName(termtype), termname.trim().toLowerCase()].filter(Boolean))];
		if (names.length === 0) {
			noClientAt.set(key, Date.now());
		} else {
			noClientAt.delete(key);
			caches.names.set(key, names);
		}
	});
}

/**
 * Emulator names of the attached client, best first: the XTVERSION name, then the `TERM` name. `[]` while unknown, on
 * error and with no client attached; the query runs in the background and never blocks. An empty answer is believed
 * for `NO_CLIENT_TTL_MS`, so a terminal that attaches later (a session started detached) is found.
 */
export function tmuxClientTerminalNames(env: NodeJS.ProcessEnv = process.env): readonly string[] {
	const emptyAt = noClientAt.get(cacheKey(env));
	if (emptyAt !== undefined && Date.now() - emptyAt < NO_CLIENT_TTL_MS) return [];
	return peek("names", caches.names, env, [], () => fillClientNames(env));
}

/**
 * The clients attached to this pane's session, one `pid created` entry each, without blocking. Uncached: a client that
 * attaches later is new here. Resolves undefined when tmux cannot answer.
 */
export function tmuxPaneClients(env: NodeJS.ProcessEnv = process.env): Promise<readonly string[] | undefined> {
	return tmuxQueryAsync(["list-clients", ...paneTargetArgs(env), "-F", "#{client_pid} #{client_created}"], env).then(
		(out) => out?.split("\n").filter((line) => line.trim() !== ""),
	);
}

/** The value of a global tmux option (`show -gv`), trimmed; undefined when tmux cannot answer. Never throws. */
export function tmuxGlobalOption(name: string, env: NodeJS.ProcessEnv = process.env): Promise<string | undefined> {
	return tmuxQueryAsync(["show", "-gv", name], env, SLOW_QUERY_TIMEOUT_MS).then((out) => out?.trim());
}

function fillFeatures(env: NodeJS.ProcessEnv): Promise<void> {
	const started = generation;
	return tmuxQueryAsync(["display-message", "-p", "#{client_termfeatures}"], env).then((out) => {
		if (started !== generation) return;
		caches.features.set(
			cacheKey(env),
			(out ?? "")
				.split(",")
				.map((feature) => feature.trim())
				.filter(Boolean),
		);
	});
}

/** The attached client's `client_termfeatures`, split on commas. `[]` on error and until the background query answers. */
export function tmuxClientTermFeatures(env: NodeJS.ProcessEnv = process.env): readonly string[] {
	return peek("features", caches.features, env, [], () => fillFeatures(env));
}

/**
 * Asks tmux, without blocking, for every answer the synchronous getters above only read from cache. Call it once at
 * startup inside tmux; it never rejects.
 */
export async function primeTmuxCaches(env: NodeJS.ProcessEnv = process.env): Promise<void> {
	if (!hasTmuxSession(env)) return;
	const key = cacheKey(env);
	await Promise.all([
		startFill(`passthrough\0${key}`, () => fillPassthrough(env)),
		startFill(`names\0${key}`, () => fillClientNames(env)),
		startFill(`features\0${key}`, () => fillFeatures(env)),
	]);
}
