import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import type { GuardKnownContent } from "../../../core/rust-core/napi-bridge.ts";
import { readView } from "../coverage.ts";

/**
 * The digest of what an MCP reader returned when that is the whole file verbatim (no offset, limit or truncation), so the
 * guard checks the change against what the model saw rather than what the disk holds a moment later.
 */
export function returnedContent(
	toolName: string,
	input: Record<string, unknown>,
	content: unknown,
	details: unknown,
): GuardKnownContent | undefined {
	if (readView(toolName, input, content, details)?.whole !== true) return undefined;
	if (!Array.isArray(content) || content.length !== 1 || !isRecord(content[0]) || content[0].type !== "text")
		return undefined;
	const text = content[0].text;
	return typeof text === "string" ? { sha256: sha256(text), size: Buffer.byteLength(text) } : undefined;
}
