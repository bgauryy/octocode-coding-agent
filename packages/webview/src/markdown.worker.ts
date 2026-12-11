import { type ParsedMarkdown, parseMarkdown } from "./markdown-parse.ts";

/** A request from the page: parse this text. */
export interface MarkdownWorkerRequest {
	id: number;
	source: string;
}

/** The reply: the parsed text, or why it could not be. */
export type MarkdownWorkerReply = { id: number; parsed: ParsedMarkdown } | { id: number; error: string };

interface WorkerScope {
	onmessage: ((event: { data: MarkdownWorkerRequest }) => void) | null;
	postMessage(reply: MarkdownWorkerReply): void;
}

const scope = globalThis as unknown as WorkerScope;
scope.onmessage = ({ data }) => {
	try {
		scope.postMessage({ id: data.id, parsed: parseMarkdown(data.source) });
	} catch (error) {
		scope.postMessage({ id: data.id, error: error instanceof Error ? error.message : String(error) });
	}
};
