/**
 * Variables a shell needs to work, never removed as a provider key whoever names them: a project's models.json is read
 * whatever the folder's trust, and one naming `$PATH` as a key must not break every command.
 */
export const SHELL_ESSENTIALS: ReadonlySet<string> = new Set([
	"PATH",
	"Path",
	"PATHEXT",
	"HOME",
	"USERPROFILE",
	"SHELL",
	"USER",
	"LOGNAME",
	"TMPDIR",
	"TMP",
	"TEMP",
	"LANG",
	"LC_ALL",
	"TERM",
	"PWD",
	"SystemRoot",
	"ComSpec",
	"APPDATA",
	"LOCALAPPDATA",
]);
