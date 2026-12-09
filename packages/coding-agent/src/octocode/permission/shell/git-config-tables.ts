/** The git configuration, environment and global-option lists the shell classification reads (re-exported by `tables.ts`). */

export const GIT_HARMLESS_PROGRAMS: readonly string[] = ["", ":", "cat", "false", "true"];
export const GIT_DATA_KEYS: readonly string[] = [
	"author.email",
	"author.name",
	"column.ui",
	"commit.gpgsign",
	"committer.email",
	"committer.name",
	"core.abbrev",
	"core.quotepath",
	"gc.auto",
	"init.defaultbranch",
	"maintenance.auto",
	"pull.ff",
	"pull.rebase",
	"tag.gpgsign",
	"user.email",
	"user.name",
];
export const GIT_DATA_SECTIONS: readonly string[] = ["advice", "color"];
export const GIT_PROGRAM_KEYS: readonly string[] = [
	"core.editor",
	"core.fsmonitor",
	"core.pager",
	"core.sshcommand",
	"sequence.editor",
];
export const GIT_PROGRAM_VARIABLES: readonly string[] = [
	"EDITOR",
	"GIT_ASKPASS",
	"GIT_EDITOR",
	"GIT_EXTERNAL_DIFF",
	"GIT_PAGER",
	"GIT_PROXY_COMMAND",
	"GIT_SEQUENCE_EDITOR",
	"GIT_SSH",
	"GIT_SSH_COMMAND",
	"PAGER",
	"SSH_ASKPASS",
	"VISUAL",
];
export const GIT_LOCATION_VARIABLES: readonly string[] = [
	"GIT_COMMON_DIR",
	"GIT_DIR",
	"GIT_EXEC_PATH",
	"GIT_OBJECT_DIRECTORY",
	"GIT_TEMPLATE_DIR",
	"GIT_WORK_TREE",
];
export const GIT_CONFIG_FILES: readonly string[] = ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM"];
/** git global options a read-only role may give. */
export const ROLE_GIT_GLOBALS: readonly string[] = [
	"--glob-pathspecs",
	"--help",
	"--icase-pathspecs",
	"--literal-pathspecs",
	"--no-advice",
	"--no-lazy-fetch",
	"--no-optional-locks",
	"--no-pager",
	"--no-replace-objects",
	"--noglob-pathspecs",
	"--version",
	"-C",
	"-P",
	"-h",
	"-v",
];
