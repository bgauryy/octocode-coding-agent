/** All launch inputs that must agree before two sessions share a server. */
import { isDeepStrictEqual } from "node:util";
import type { McpServerEntry } from "./config.ts";
import type { McpOAuthCredentialStore } from "./oauth.ts";
import type { McpTransportFactory } from "./runtime/transport.ts";
import type { McpFeatureState } from "./state.ts";

export interface SharedStdioKey {
	entry: McpServerEntry;
	preparedLaunch: McpServerEntry;
	cwd: string;
	trusted: boolean;
	credentials: McpOAuthCredentialStore | undefined;
	createTransport: McpTransportFactory | undefined;
	logPath: string | undefined;
}

export function sharedStdioKey(
	state: McpFeatureState,
	entry: McpServerEntry,
	preparedLaunch: McpServerEntry,
): SharedStdioKey {
	return {
		entry: structuredClone(entry),
		preparedLaunch: structuredClone(preparedLaunch),
		cwd: state.sessionCwd,
		trusted: state.projectTrusted,
		credentials: state.options.credentials,
		createTransport: state.options.createTransport,
		logPath: state.options.logPath,
	};
}

export function sameKey(a: SharedStdioKey, b: SharedStdioKey): boolean {
	return (
		a.cwd === b.cwd &&
		a.trusted === b.trusted &&
		a.credentials === b.credentials &&
		a.createTransport === b.createTransport &&
		a.logPath === b.logPath &&
		isDeepStrictEqual(a.entry, b.entry) &&
		isDeepStrictEqual(a.preparedLaunch, b.preparedLaunch)
	);
}
