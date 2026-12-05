import type { SourceGrant } from "./request.ts";

/**
 * The credential stores of other coding-agent command-line tools: Claude Code, Codex, OpenCode, the Copilot CLI and the
 * Gemini CLI, as the dialog names them. Rust finds a read of one (`crates/octocode-core-policy/src/credential.rs`); it is
 * a `credential.read` like a read of Octocode's own store, and also a `credential.vendor` reason, which asks in `full`
 * too: the tokens belong to another program's sign-in, which Octocode never needs to read. The user's "Allow reads of
 * <store> for this session" answers it for that store (`vendorGrant`), so it asks once per store.
 */
export interface VendorStore {
	id: "claude-code" | "codex" | "opencode" | "copilot" | "gemini";
	/** As the dialog names it: "Claude Code's credential store". */
	name: string;
}

export const VENDOR_STORES: readonly VendorStore[] = [
	{ id: "claude-code", name: "Claude Code's credential store" },
	{ id: "codex", name: "Codex's credential store" },
	{ id: "opencode", name: "OpenCode's credential store" },
	{ id: "copilot", name: "the Copilot CLI's credential store" },
	{ id: "gemini", name: "the Gemini CLI's credential store" },
];

/** The session answer of a vendor store read: "Allow reads of Claude Code's credential store for this session". */
export const vendorGrant = (store: VendorStore): SourceGrant => ({
	key: store.id,
	label: `reads of ${store.name}`,
	reason: "credential.vendor",
});
