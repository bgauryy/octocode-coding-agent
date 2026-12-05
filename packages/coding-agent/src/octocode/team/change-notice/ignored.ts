import fs from "node:fs";
import path from "node:path";
import ignore, { type Ignore } from "ignore";

/**
 * Names that editors and atomic writers create and remove around a real write (`.!1234!file`, `*.tmp`, `*.swp`, `file~`,
 * the pool's own lock files and pending owners (a real `Cargo.lock` is kept)): a change to one is churn, not someone's edit.
 */
const TEMP_NAME =
	/^\.!\d+!|^\.#|^\.?#.*#$|~$|\.(?:tmp|temp|swp|swx|swo)$|^\.octocode-.*\.lock(?:\.owner)?$|\.lock\.owner\.pending-|^4913$|\.crswap$|\.part$/;

/** Whether `name` (a file or folder name) is an editor or atomic-write temp file. */
export const isTempName = (name: string): boolean => TEMP_NAME.test(name);

const MAX_RULE_FILES = 256;

interface Rules {
	mtimeMs: number;
	matcher: Ignore | undefined;
}

/** The `.gitignore` of each folder met, reread when its mtime moves; bounded, oldest dropped first. */
const rules = new Map<string, Rules>();

function rulesOf(dir: string): Ignore | undefined {
	const file = path.join(dir, ".gitignore");
	const mtimeMs = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? -1;
	const known = rules.get(dir);
	if (known && known.mtimeMs === mtimeMs) return known.matcher;
	let matcher: Ignore | undefined;
	if (mtimeMs >= 0) {
		try {
			matcher = ignore().add(fs.readFileSync(file, "utf8"));
		} catch {
			// An unreadable ignore file ignores nothing.
		}
	}
	rules.delete(dir);
	rules.set(dir, { mtimeMs, matcher });
	if (rules.size > MAX_RULE_FILES) rules.delete(rules.keys().next().value as string);
	return matcher;
}

/**
 * Whether `file` (absolute, inside `root`) is git-ignored or a temp file: the `.gitignore` of `root` and of every folder
 * down to the file apply, each to the path relative to its own folder; a folder that is gone is matched as a folder too.
 */
export function isNoise(root: string, file: string): boolean {
	const relative = path.relative(root, file);
	if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return false;
	const parts = relative.split(path.sep);
	if (parts.some(isTempName)) return true;
	let dir = root;
	for (let depth = 0; depth < parts.length; depth++) {
		const matcher = rulesOf(dir);
		if (matcher) {
			const rest = parts.slice(depth).join("/");
			if (matcher.ignores(rest) || matcher.ignores(`${rest}/`)) return true;
		}
		dir = path.join(dir, parts[depth]!);
	}
	return false;
}
