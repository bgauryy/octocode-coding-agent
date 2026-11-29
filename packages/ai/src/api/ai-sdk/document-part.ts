import type { DocumentContent } from "../../types.ts";

/** A user document as the AI SDK's provider-neutral file part, which each adapter maps to its native block. */
export function documentPart(block: DocumentContent) {
	return {
		type: "file" as const,
		mediaType: block.mimeType,
		data: { type: "data" as const, data: block.data },
		...(block.name ? { filename: block.name } : {}),
	};
}
