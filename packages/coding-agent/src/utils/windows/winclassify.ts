import {
	computed,
	elementTargets,
	elementText,
	normalizedTarget,
	protectedTarget,
	switchOff,
	textTargets,
	unquote,
	wipesRoot,
} from "./winclassify/targets.ts";
import type { Classification, ParseScript, ScriptCommand, ScriptElement } from "./winclassify/types.ts";

/**
 * Which PowerShell commands are destructive. The helper's parser (winhelper-script.ts) only reports the commands of a
 * script and their arguments; everything that decides (aliases, `-Command` and `-EncodedCommand` unwrapping, `cmd /c`,
 * which Remove-Item forms wipe data) lives here, so it runs and is tested on any platform. A flag of the same kind as
 * the POSIX one in permission/shell.ts: it flags common destructive commands, and is not a security boundary. A command
 * whose name is computed (`& $tool -Recurse C:\`) is not judged: its target is unknown, and flagging every `& $exe` would
 * make the flag meaningless.
 */

/** How many `pwsh -Command` / `Invoke-Expression` layers are followed before the command counts as unparsed. */
const MAX_DEPTH = 4;

/** Built-in aliases of the cmdlets checked here (lower case). */
const ALIASES: Readonly<Record<string, string>> = {
	rm: "remove-item",
	ri: "remove-item",
	del: "remove-item",
	erase: "remove-item",
	rd: "remove-item",
	rmdir: "remove-item",
	clc: "clear-content",
	iex: "invoke-expression",
};
/** Aliases that cmd.exe also has, and the `/s` switch that makes them recursive there (`rd /s`, `del /s /q`). */
const CMD_REMOVERS = new Set(["del", "erase", "rd", "rmdir"]);
/** Commands that wipe a disk or power the machine off or restart it, whatever their arguments. */
const ALWAYS_DESTRUCTIVE = new Set([
	"format-volume",
	"clear-disk",
	"remove-partition",
	"initialize-disk",
	"stop-computer",
	"restart-computer",
	"shutdown",
	"diskpart",
]);
/** The ones of these that only power the machine off or restart it. */
const POWER_OFF = new Set(["stop-computer", "restart-computer", "shutdown"]);
const POWERSHELLS = new Set(["pwsh", "powershell", "pwsh-preview"]);

/** Parameters of Remove-Item and of every cmdlet (PowerShell accepts any unambiguous prefix of a parameter name). */
const REMOVE_PARAMS = [
	"path",
	"literalpath",
	"filter",
	"include",
	"exclude",
	"recurse",
	"force",
	"stream",
	"whatif",
	"confirm",
	"credential",
	"usetransaction",
	"verbose",
	"debug",
	"erroraction",
	"warningaction",
	"informationaction",
	"progressaction",
	"errorvariable",
	"warningvariable",
	"informationvariable",
	"outvariable",
	"outbuffer",
	"pipelinevariable",
];
/** Of those, the ones that take the next word as their value. */
const VALUE_PARAMS = new Set(["path", "literalpath", "filter", "include", "exclude", "stream", "credential"]);
/** `powershell.exe` / `pwsh` parameters, for resolving prefixes such as `-c`, `-e` and `-ec`. */
const SHELL_PARAMS = [
	"command",
	"encodedcommand",
	"file",
	"executionpolicy",
	"workingdirectory",
	"version",
	"configurationname",
	"inputformat",
	"outputformat",
	"windowstyle",
	"settingsfile",
	"custompipename",
];
/** The short forms `pwsh` itself accepts for them, which a bare prefix would leave ambiguous. */
const SHELL_ALIASES: Readonly<Record<string, string>> = {
	c: "command",
	e: "encodedcommand",
	ec: "encodedcommand",
	f: "file",
};
/** `powershell.exe` parameters whose next word is a value, not part of the script. */
const SHELL_VALUE_PARAMS = new Set(
	SHELL_PARAMS.filter((name) => name !== "command" && name !== "encodedcommand" && name !== "file"),
);

/** The parameter `name` stands for: an exact match, else the only one that starts with it (ambiguous or unknown: undefined). */
function resolveParam(name: string, params: readonly string[]): string | undefined {
	const lower = name.toLowerCase();
	if (params.includes(lower)) return lower;
	const found = params.filter((each) => each.startsWith(lower));
	return lower !== "" && found.length === 1 ? found[0] : undefined;
}

/** The program name of a command, lower case, without its folder, module prefix or `.exe`. */
function programName(name: string): string {
	return name
		.slice(Math.max(name.lastIndexOf("\\"), name.lastIndexOf("/")) + 1)
		.toLowerCase()
		.replace(/\.exe$/, "");
}

/**
 * The switches of a cmd.exe word that is only switches, lower case: `/s` is `['s']`, `/s/q` and `/S/Q` are `['s','q']`,
 * `/A:H/S` is `['a','s']` (cmd reads them as one cluster). A path (`/tmp/s`) or anything else is undefined.
 */
function cmdSwitches(word: string): string[] | undefined {
	if (!/^(?:\/[a-z?](?::[^/]*)?)+$/i.test(word)) return undefined;
	return [...word.matchAll(/\/([a-z?])/gi)].map((match) => match[1].toLowerCase());
}

const hasSwitch = (word: string, letter: string): boolean => cmdSwitches(word)?.includes(letter) === true;

/** Why a command is destructive, and whether it wipes a protected folder or a disk. */
interface Danger {
	danger: string;
	catastrophic: boolean;
}

/** `rd /s` and `del /s` (cmd.exe) on `words`, their arguments. */
const cmdRemoval = (name: string, words: readonly string[]): Danger => ({
	danger: `\`${name} /s\` (recursive delete)`,
	catastrophic: words.some((word) => cmdSwitches(word) === undefined && wipesRoot(word)),
});

/** What a `Remove-Item` (or alias) call with these arguments removes, when that is a lot. */
function removalDanger(name: string, args: readonly ScriptElement[]): Danger | undefined {
	// `rd /s` and `del /s /q` are cmd.exe syntax; PowerShell reads `/s` as a path, so the intent is what is flagged.
	if (CMD_REMOVERS.has(name) && args.some((arg) => arg.param === undefined && hasSwitch(elementText(arg), "s")))
		return cmdRemoval(
			name,
			args.filter((arg) => arg.param === undefined).flatMap((arg) => elementTargets(arg)),
		);
	let recurse = false;
	let force = false;
	// `-Include *.tmp` and its like leave the rest of the folder in place.
	let filtered = false;
	const targets: string[] = [];
	for (let at = 0; at < args.length; at++) {
		const arg = args[at];
		if (arg.param === undefined) {
			targets.push(...elementTargets(arg));
			continue;
		}
		const param = resolveParam(arg.param, REMOVE_PARAMS);
		if (param === "whatif" && !switchOff(arg)) return undefined;
		if (param === "filter" || param === "include" || param === "exclude") filtered = true;
		if (param === "recurse") recurse = !switchOff(arg);
		else if (param === "force") force = !switchOff(arg);
		else if (param && VALUE_PARAMS.has(param) && arg.arg === undefined) {
			const next = args[++at];
			if (next && (param === "path" || param === "literalpath")) targets.push(...elementTargets(next));
		} else if (param === "path" || param === "literalpath") {
			targets.push(...textTargets(arg.arg!));
		}
	}
	if (!recurse && !force) return undefined;
	const checked = targets.map(normalizedTarget);
	const wipes = recurse && targets.some(wipesRoot);
	const reaches = wipes || checked.some(({ path, wildcard }) => protectedTarget(path) || wildcard);
	const unknown = recurse && (targets.length === 0 || checked.some(({ path }) => computed(path)));
	if (!reaches && !unknown) return undefined;
	const flags = [recurse ? "-Recurse" : "", force ? "-Force" : ""].filter(Boolean).join(" ");
	return {
		danger: `Remove-Item ${flags} on ${targets.length > 0 ? targets.join(" ") : "its piped input"}`,
		catastrophic: wipes && !filtered,
	};
}

/** `cmd /c <script>`: the script text, or undefined when the command is not cmd running one. */
function cmdScript(args: readonly ScriptElement[]): string | undefined {
	const at = args.findIndex(
		(arg) => arg.param === undefined && (hasSwitch(elementText(arg), "c") || hasSwitch(elementText(arg), "k")),
	);
	return at < 0
		? undefined
		: args
				.slice(at + 1)
				.map(elementText)
				.join(" ");
}

/** A disk wipe or power-off, in PowerShell or cmd: `name` with its argument words. */
function systemDanger(name: string, words: readonly string[]): Danger | undefined {
	if (ALWAYS_DESTRUCTIVE.has(name)) return { danger: `\`${name}\``, catastrophic: !POWER_OFF.has(name) };
	const drive = name === "format" ? words.find((word) => /^[a-z]:/i.test(word)) : undefined;
	return drive === undefined ? undefined : { danger: `\`format ${drive}\``, catastrophic: true };
}

/** Words that introduce another command: `if exist X rd /s`, `else rd /s`, `for … do rd /s`. */
const CMD_BLOCKS = new Set(["if", "else", "for", "do"]);

/** One simple cmd.exe command split into words: recursive `rd`/`del`, `format X:`, or a system command; also behind `if`, `for`, `@` and a parenthesis. */
function cmdDanger(words: readonly string[]): Danger | undefined {
	const tidy = words.map((word) => word.replace(/^[@(]+/, "").replace(/\)+$/, ""));
	const name = programName(tidy[0] ?? "");
	if (CMD_BLOCKS.has(name)) {
		for (let at = 1; at < tidy.length; at++) {
			const danger = cmdDanger(tidy.slice(at));
			if (danger) return danger;
		}
		return undefined;
	}
	const rest = tidy.slice(1);
	if (CMD_REMOVERS.has(name) && rest.some((word) => hasSwitch(word, "s"))) return cmdRemoval(name, rest);
	return systemDanger(name, rest);
}

/** Splits a cmd.exe line at `&`, `&&`, `|` and `||` and checks each command; words keep quoted spaces, and `^` escapes the next character (`r^d`). */
function cmdLineDanger(line: string): Danger | undefined {
	let first: Danger | undefined;
	for (const part of line.replace(/\^(.?)/gs, "$1").split(/&&|\|\||[&|]/)) {
		const words = [...part.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]);
		const danger = cmdDanger(words);
		if (danger?.catastrophic) return danger;
		first ??= danger;
	}
	return first;
}

/** The script a nested `pwsh`/`powershell` call runs: `-Command <words>`, `-EncodedCommand <base64>`, or a bare first word; null when it cannot be found (`-File`, no script). */
function shellScript(args: readonly ScriptElement[]): { script: string } | { unparsed: true } | null {
	for (let at = 0; at < args.length; at++) {
		const arg = args[at];
		if (arg.param === undefined) return { script: args.slice(at).map(elementText).join(" ") };
		const param = SHELL_ALIASES[arg.param.toLowerCase()] ?? resolveParam(arg.param, SHELL_PARAMS);
		if (param === "file") return null;
		if (param === "command") {
			const words =
				arg.arg === undefined
					? args.slice(at + 1).map(elementText)
					: [unquote(arg.arg), ...args.slice(at + 1).map(elementText)];
			return words.length > 0 ? { script: words.join(" ") } : null;
		}
		if (param === "encodedcommand") {
			const encoded =
				arg.arg !== undefined
					? unquote(arg.arg)
					: args[at + 1] && args[at + 1].param === undefined
						? elementText(args[at + 1])
						: "";
			const bytes = Buffer.from(encoded, "base64");
			// Valid base64 of UTF-16: an even byte count that decodes back to the same text.
			return encoded !== "" &&
				bytes.length > 0 &&
				bytes.length % 2 === 0 &&
				bytes.toString("base64").replace(/=+$/, "") === encoded.replace(/=+$/, "")
				? { script: bytes.toString("utf16le") }
				: { unparsed: true };
		}
		if (param && SHELL_VALUE_PARAMS.has(param) && arg.arg === undefined) at++;
	}
	return null;
}

/** What one command is: a flagged danger, a script to check as PowerShell, or a script that cannot be unwrapped. */
function inspect(command: ScriptCommand): Danger | { script: string } | { unparsed: true } | undefined {
	if (command.name === null) return undefined;
	const typed = programName(command.name);
	const name = ALIASES[typed] ?? typed;
	const words = command.args.filter((arg) => arg.param === undefined).map(elementText);
	if (name === "remove-item") return removalDanger(typed, command.args);
	if (name === "clear-content") {
		const hit = command.args
			.filter((arg) => arg.param === undefined)
			.flatMap(elementTargets)
			.map(normalizedTarget)
			.find(({ path, wildcard }) => protectedTarget(path) || wildcard);
		return hit ? { danger: `Clear-Content on ${hit.path}`, catastrophic: false } : undefined;
	}
	if (name === "invoke-expression") {
		const first = command.args.find((arg) => arg.param === undefined);
		return first?.value !== undefined
			? { script: first.value }
			: { danger: "Invoke-Expression of a script built at run time", catastrophic: false };
	}
	if (POWERSHELLS.has(name)) return shellScript(command.args) ?? undefined;
	if (name === "cmd") {
		const script = cmdScript(command.args);
		return script === undefined ? undefined : cmdLineDanger(script);
	}
	return systemDanger(name, words);
}

/**
 * Whether `script` runs a destructive PowerShell or cmd command, following `pwsh -Command`, `-EncodedCommand` and
 * `Invoke-Expression` into the script they run. `parsed: false` when any layer cannot be read: the caller treats that
 * as destructive. A script that parsed and showed nothing destructive is `{ parsed: true }`. A catastrophic command
 * anywhere in the script is the answer, else the first destructive one.
 */
export async function classifyScript(script: string, parse: ParseScript, depth = 0): Promise<Classification> {
	if (depth > MAX_DEPTH) return { parsed: false };
	const commands = await parse(script);
	if (!commands) return { parsed: false };
	let parsed = true;
	let first: Classification | undefined;
	for (const command of commands) {
		const found = inspect(command);
		if (!found) continue;
		if ("danger" in found) {
			if (found.catastrophic) return { destructive: found.danger, catastrophic: true, parsed: true };
			first ??= { destructive: found.danger, parsed: true };
			continue;
		}
		if ("unparsed" in found) {
			parsed = false;
			continue;
		}
		const inner = await classifyScript(found.script, parse, depth + 1);
		if (inner.catastrophic) return inner;
		if (inner.destructive !== undefined) first ??= inner;
		else if (!inner.parsed) parsed = false;
	}
	return first ?? { parsed };
}
