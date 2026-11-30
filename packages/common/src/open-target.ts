import { spawn } from "node:child_process";
import path from "node:path";
import { OPEN_BROWSER_ENV } from "./env.ts";

/** What `openTarget` needs of the host; replaceable so a test never opens a real application. */
export interface OpenTargetOptions {
	platform?: NodeJS.Platform;
	env?: Readonly<Record<string, string | undefined>>;
	spawn?: typeof spawn;
}

/** %SystemRoot%, else %windir%, else `C:\Windows`; a value without a drive letter could resolve elsewhere and is skipped. */
function windowsRoot(env: Readonly<Record<string, string | undefined>>): string {
	for (const name of ["SystemRoot", "windir"]) {
		const key = Object.keys(env).find((each) => each.toLowerCase() === name.toLowerCase());
		const value = key === undefined ? undefined : env[key]?.trim();
		if (value && /^[a-z]:[\\/]/i.test(value)) return path.win32.normalize(value).replace(/\\+$/, "");
	}
	return "C:\\Windows";
}

/**
 * The program and arguments that open `target` with its default handler on `platform`. None goes through a shell:
 * on Windows `cmd /c start` would re-parse the target (`&`, `|`, `^`, and `%VAR%` even inside quotes), so the URL
 * handler is called through `rundll32` by its absolute System32 path, since Windows looks a bare name up in the
 * current folder first.
 */
export function openTargetCommand(
	target: string,
	platform: NodeJS.Platform = process.platform,
	env: Readonly<Record<string, string | undefined>> = process.env,
): { command: string; args: string[] } {
	if (platform === "darwin") return { command: "open", args: [target] };
	if (platform === "win32")
		return {
			command: path.win32.join(windowsRoot(env), "System32", "rundll32.exe"),
			args: ["url.dll,FileProtocolHandler", target],
		};
	return { command: "xdg-open", args: [target] };
}

/** File extensions, lower case, from a space-separated list. */
const extensions = (list: string): ReadonlySet<string> => new Set(list.split(" "));
/** macOS bundles and installers: shown as text they would read as binary. */
const MAC_PACKAGES = extensions(
	"action app appex bundle dmg jar kext mdimporter mobileconfig mpkg osax pkg plugin prefpane qlgenerator saver workflow",
);
const POSIX_SCRIPTS = "bash csh fish ksh sh tcsh zsh";
const MAC_LAUNCHERS = extensions(`command fileloc inetloc terminal tool webloc ${POSIX_SCRIPTS}`);
const LINUX_LAUNCHERS = extensions(
	`appimage bin deb desktop flatpak flatpakref jar pl py rb rpm run snap ${POSIX_SCRIPTS}`,
);
/** What Windows runs, installs or follows besides `PATHEXT`: programs, installers, shortcuts, scripts, registry files. */
const WINDOWS_LAUNCHERS = extensions(
	"application appinstaller appref-ms appx appxbundle bat cmd com cpl exe gadget hta inf jar jnlp js jse library-ms lnk " +
		"msc msi msix msixbundle msp msu pif ps1 psm1 py pyw reg scf scr settingcontent-ms sh url vbe vbs wsf wsh",
);

function extensionOf(file: string): string {
	const name = /[^\\/]*$/.exec(file.replace(/[\\/]+$/, ""))?.[0] ?? "";
	const dot = name.lastIndexOf(".");
	return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/**
 * Whether the system's default handler would run, install or follow `file` instead of showing it: a script, a program,
 * an installer, a shortcut or an app bundle, by its extension (any case; on Windows `PATHEXT` adds to the list). A
 * POSIX executable bit and a macOS bundle directory are not visible here: a caller that can read the file checks them.
 */
export function launchesWhenOpened(
	file: string,
	platform: NodeJS.Platform = process.platform,
	env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
	const extension = extensionOf(file);
	if (!extension) return false;
	if (platform === "darwin") return MAC_PACKAGES.has(extension) || MAC_LAUNCHERS.has(extension);
	if (platform === "win32") {
		const key = Object.keys(env).find((name) => name.toLowerCase() === "pathext");
		const pathext = (key === undefined ? "" : (env[key] ?? ""))
			.split(";")
			.map((entry) => entry.trim().replace(/^\./, "").toLowerCase());
		return WINDOWS_LAUNCHERS.has(extension) || pathext.includes(extension);
	}
	return LINUX_LAUNCHERS.has(extension);
}

/** Whether a macOS file is an app bundle or an installer, by its extension. */
export function isMacPackage(file: string): boolean {
	return MAC_PACKAGES.has(extensionOf(file));
}

/**
 * The program and arguments that show `file` in the file manager without opening it: Finder selects it (`open -R`);
 * elsewhere its folder opens with the default handler (a folder is never run).
 */
export function revealTargetCommand(
	file: string,
	platform: NodeJS.Platform = process.platform,
	env: Readonly<Record<string, string | undefined>> = process.env,
): { command: string; args: string[] } {
	if (platform === "darwin") return { command: "open", args: ["-R", file] };
	const folder = (platform === "win32" ? path.win32 : path.posix).dirname(file);
	return openTargetCommand(folder, platform, env);
}

/**
 * Opens a URL or file with the system's default handler (`open`, `xdg-open` or the Windows URL handler), detached so
 * it outlives this process. Resolves once the opener started; rejects with the spawn error (a missing `xdg-open`, for
 * one), or at once when `OPEN_BROWSER_ENV` is `0`. Whether the handler then succeeds is not reported: callers that
 * need the target used also show it.
 */
export function openTarget(target: string, options: OpenTargetOptions = {}): Promise<void> {
	return startSystem(target, openTargetCommand(target, options.platform, options.env), options);
}

/**
 * Shows `file` in the file manager without opening it (`revealTargetCommand`): a file inside an app bundle is selected
 * in Finder, never the bundle launched. Resolves and rejects as `openTarget` does.
 */
export function revealTarget(file: string, options: OpenTargetOptions = {}): Promise<void> {
	return startSystem(file, revealTargetCommand(file, options.platform, options.env), options);
}

function startSystem(
	target: string,
	{ command, args }: { command: string; args: string[] },
	options: OpenTargetOptions,
): Promise<void> {
	// A caller's own `spawn` (a test's) is not the system's: only the system opener is turned off.
	if (!options.spawn && (options.env ?? process.env)[OPEN_BROWSER_ENV] === "0")
		return Promise.reject(new Error(`Opening an application is turned off (${OPEN_BROWSER_ENV}=0): ${target}`));
	return new Promise((resolve, reject) => {
		const child = (options.spawn ?? spawn)(command, args, { detached: true, stdio: "ignore", windowsHide: true });
		child.once("error", reject);
		child.once("spawn", () => {
			child.unref();
			resolve();
		});
	});
}
