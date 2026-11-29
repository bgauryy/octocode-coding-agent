import { READ_ONLY_ENV, SUBAGENT_ENV, envFlag } from "@octocodeai/octocode-common/env";

/** Whether this process is a read-only subagent: the parent set the flag from the profile; a session that merely inherits it is not one. */
export const readOnlyRole = (env: NodeJS.ProcessEnv = process.env): boolean =>
	envFlag(env, SUBAGENT_ENV) && envFlag(env, READ_ONLY_ENV);
