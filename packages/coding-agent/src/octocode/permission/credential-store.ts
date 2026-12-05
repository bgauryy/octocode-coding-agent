import os from "node:os";
import path from "node:path";
import type { GateAnswer, GateQuestion } from "@octocodeai/octocode-contracts/gate-question";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { isMcpToolName } from "@octocodeai/octocode-common/mcp-names";
import { getAgentDir, getPiConfigDirs, getOctocodeHome } from "../../config.ts";
import { gateDecide } from "../../core/rust-core/gate-decide.ts";
import { projectModelsPaths } from "../../core/model-config/project.ts";
import { modelsFileHoldsLiteralKey } from "../../core/models-json-keys.ts";
import { readerLocations } from "../shared/local-reads.ts";
import type { AskReason } from "./mode.ts";
import type { SourceGrant } from "./request.ts";
import { VENDOR_STORES, vendorGrant, type VendorStore } from "./vendor-credentials.ts";

/**
 * Reads of a credential store: Octocode's own `auth.json` and `mcp-auth.json`, a `models.json` that holds a literal
 * `apiKey`, other command-line tools' credential files under the home (`~/.aws/credentials`, `~/.netrc`, …), other coding
 * agents' stores (`vendor-credentials.ts`), and the commands that print a stored secret (keychain reads, an encoded
 * PowerShell script, `octocode auth print-*`, `opencode auth export`). Rust decides which calls read one (the
 * `credential-read` gate family, `crates/octocode-core-policy/src/credential.rs`); this module supplies where this
 * machine's folders are and renders the reply. A read is a `credential.read` reason: it asks in `manual` and
 * `workspace`, and `full` runs it and records it. A read of another coding agent's store also carries
 * `credential.vendor`, which asks in `full` too, until the user allows that store for the session. Writes are not decided
 * here: the shell family refuses those in every mode. Best effort, not a sandbox: a path the call does not spell is not seen.
 */

/** The variables a vendor store's folder is spelled from. */
const VENDOR_VARIABLES = ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME"] as const;
/** The model list: a credential file only when it holds a literal `apiKey`. */
const MODELS_FILE = "models.json";

type CredentialReadQuestion = Extract<GateQuestion, { family: "credential-read" }>;

/** The question Rust answers for a credential read: where this machine's stores are, and the call. */
function credentialReadQuestion(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	grants: readonly string[] = [],
): CredentialReadQuestion {
	const stores = [...new Set([getAgentDir(), getOctocodeHome(), ...getPiConfigDirs()])];
	const models = projectModelsPaths(cwd, true);
	const env: Record<string, string> = {};
	for (const name of VENDOR_VARIABLES) {
		const value = process.env[name];
		if (value) env[name] = path.resolve(value);
	}
	return {
		family: "credential-read",
		tool: toolName,
		input,
		facts: {
			cwd,
			home: os.homedir(),
			stores,
			models,
			literalKeyModels: [...stores.map((store) => path.join(store, MODELS_FILE)), ...models].filter((file) =>
				modelsFileHoldsLiteralKey(canonicalPath(file)),
			),
			env,
			locations: isMcpToolName(toolName) ? readerLocations(input).files : [],
			grants: [...grants],
		},
	};
}

/** What a read of a credential store found: the path or command that reads it, and the vendor store when it is another tool's. */
export interface CredentialHit {
	found: string;
	store?: VendorStore;
}

/** Rust's answer for the call: allow, or an ask with `found` and, for another agent's store, `store`. */
const credentialAnswer = (
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	grants: readonly string[] = [],
): GateAnswer => gateDecide(credentialReadQuestion(toolName, input, cwd, grants));

const hitOf = (answer: GateAnswer): CredentialHit | undefined => {
	if (answer.decision === "allow") return undefined;
	const store = VENDOR_STORES.find((each) => each.id === answer.params?.store);
	return { found: answer.params?.found ?? "", ...(store ? { store } : {}) };
};

/** What `toolName` called with `input` reads of a credential store, or undefined. */
export const credentialHit = (
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
): CredentialHit | undefined => hitOf(credentialAnswer(toolName, input, cwd));

/** `credentialHit`'s path or command alone. */
export const credentialRead = (toolName: string, input: Record<string, unknown>, cwd: string): string | undefined =>
	credentialHit(toolName, input, cwd)?.found;

/**
 * The reasons, reason line and session answer a credential read adds to its request, or undefined for a call that reads
 * no store. `granted` tells which vendor stores the user allowed for the session; Rust answers `credential.vendor` for any
 * other vendor store and `credential.read` for the rest.
 */
export function credentialCheck(
	toolName: string,
	input: Record<string, unknown>,
	cwd: string,
	granted: (grant: SourceGrant) => boolean,
): { reasons: AskReason[]; reason: string; grant?: SourceGrant } | undefined {
	const grants = VENDOR_STORES.filter((store) => granted(vendorGrant(store))).map((store) => store.id);
	const answer = credentialAnswer(toolName, input, cwd, grants);
	const hit = hitOf(answer);
	if (!hit) return undefined;
	if (answer.code !== "credential.vendor" || !hit.store)
		return {
			reasons: ["credential.read"],
			reason: `reads a credential file or store (${hit.found}): API keys and tokens in it would enter the model context`,
		};
	return {
		reasons: ["credential.read", "credential.vendor"],
		reason: `reads ${hit.store.name} (${hit.found}): another program's sign-in tokens would enter the model context, so this asks in every mode`,
		grant: vendorGrant(hit.store),
	};
}
