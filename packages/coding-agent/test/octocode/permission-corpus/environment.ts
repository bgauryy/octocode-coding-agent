import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { vi } from "vitest";

/** The home folder every corpus case is judged under: a fixed name, so the recorded decisions do not depend on the machine. */
const HOME = "/home/corpus";

/** The sync calls the permission code makes on home-relative paths (stores to protect, credential files to find). */
const PROBES = [
	"lstatSync",
	"statSync",
	"existsSync",
	"realpathSync",
	"accessSync",
	"readFileSync",
	"readdirSync",
	"readlinkSync",
] as const;

type Outcome = { kind: "value"; value: unknown } | { kind: "missing"; props: Record<string, unknown>; message: string };
type Probe = (...args: unknown[]) => unknown;

const originals = new Map<string, Probe>();
const answers = new Map<string, Outcome>();

/** The fixed home, and where macOS resolves it to (`/home` is a link into the data volume). */
const HOMES = [HOME, `/System/Volumes/Data${HOME}`];

const underHome = (value: unknown): value is string =>
	typeof value === "string" && HOMES.some((home) => value === home || value.startsWith(`${home}/`));

/**
 * `/home` is an automounted folder on macOS: every look-up under the fixed home costs about 10 ms before it fails, and one
 * case makes about eighty. The folder never exists, so the first answer for a path (not found) is the answer for good; the
 * call is made once per path and call shape. Anything else, and any call that finds something, goes straight to the disk.
 */
function remembering(name: string, original: Probe): Probe {
	return function (this: unknown, ...args: unknown[]): unknown {
		if (!underHome(args[0])) return original.apply(this, args);
		const key = `${name}\0${JSON.stringify(args, (_, value) => (typeof value === "bigint" ? String(value) : value))}`;
		const known = answers.get(key);
		if (known?.kind === "value") return known.value;
		if (known?.kind === "missing") throw Object.assign(new Error(known.message), known.props);
		try {
			const value = original.apply(this, args);
			// Only "nothing there" is remembered: a call that finds the folder (a machine that has it) is never cached.
			if (value === undefined || value === false) answers.set(key, { kind: "value", value });
			return value;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException | undefined)?.code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				const { message, ...props } = error as Error & Record<string, unknown>;
				answers.set(key, { kind: "missing", props, message });
			}
			throw error;
		}
	};
}

/** A fixed home and temporary folder, no stores of this machine's own, no shell start-up files, and cheap misses under the home. */
export function stubCorpusEnvironment(): void {
	vi.stubEnv("HOME", HOME);
	vi.stubEnv("USERPROFILE", HOME);
	vi.stubEnv("TMPDIR", "/tmp");
	for (const name of [
		"OCTOCODE_HOME",
		"OCTOCODE_CODING_AGENT_DIR",
		"CODEX_HOME",
		"CLAUDE_CONFIG_DIR",
		"XDG_DATA_HOME",
		"OCTOCODE_AGENT_SCRATCH",
	])
		vi.stubEnv(name, undefined);
	vi.stubEnv("NODE_OPTIONS", "");
	vi.stubEnv("BASH_ENV", "");
	for (const name of PROBES) {
		if (originals.has(name)) continue;
		const original = fs[name] as unknown as Probe;
		originals.set(name, original);
		// `realpathSync.native` and the like stay reachable on the replacement.
		(fs as unknown as Record<string, Probe>)[name] = Object.assign(remembering(name, original), original);
		const native = (original as Probe & { native?: Probe }).native;
		if (native) (fs[name] as unknown as { native: Probe }).native = remembering(`${name}.native`, native);
	}
	syncBuiltinESMExports();
}

/** Undoes `stubCorpusEnvironment`. */
export function restoreCorpusEnvironment(): void {
	vi.unstubAllEnvs();
	for (const [name, original] of originals) (fs as unknown as Record<string, Probe>)[name] = original;
	originals.clear();
	answers.clear();
	syncBuiltinESMExports();
}
