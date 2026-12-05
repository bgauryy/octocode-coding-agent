/**
 * The tool names the generic layers (system prompt, permission gate, hooks, profiles) reason about, and the groups they
 * form, in one place so a tool is renamed or added here and nowhere else. Octocode ships `edit` for exact replacements,
 * `file` for writes, deletes and patches, and the MCP readers for every read.
 */

/** The shell tool and the file-change tools. */
export const BASH_TOOL = "bash";
export const FILE_TOOL = "file";
export const EDIT_TOOL = "edit";

/** Whether `name` is one of Octocode's file-change tools (`file`, `edit`), which share one engine and result shape. */
export const isChangeTool = (name: unknown): boolean => name === FILE_TOOL || name === EDIT_TOOL;
