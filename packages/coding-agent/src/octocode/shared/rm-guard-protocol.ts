/**
 * What the `rm` stand-in of the agent shells (`cli/shim.ts`), its check (`cli/rm-guard.ts`) and the shells that start
 * it agree on. Imports nothing: the check loads on every recursive `rm`.
 */

/** The variable that tells an agent shell's `rm` what is protected: `RmGuardFacts` as JSON, or `RM_GUARD_OFF`. */
export const RM_GUARD_ENV = "OCTOCODE_RM_GUARD";

/** The value with which `rm` runs unchecked: `bypass` mode, or a delete the user approved. */
export const RM_GUARD_OFF = "off";

/** `env` for one command whose `rm` runs unchecked; `env` itself keeps its check. */
export const withoutRmGuard = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => ({ ...env, [RM_GUARD_ENV]: RM_GUARD_OFF });

/** The check's exit code for a delete that may run. Any other, a crash's included, refuses it. */
export const RM_GUARD_ALLOWS = 10;

/** Its exit code once it has said why the delete is refused. */
export const RM_GUARD_REFUSES = 11;

/** Marks a folder whose `rm` is a stand-in, so no stand-in takes another for the real one. */
export const RM_GUARD_MARK = ".octocode-rm";
