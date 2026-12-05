import { textOf, type CapturedRequest } from "../../src/trace.ts";

/** Script markers follow the terminal provenance header on current Octocode requests. Keep the captured wire intact. */
export function position(request: CapturedRequest): { turn: string; replies: number } {
	const marker = (content: unknown): string | undefined =>
		textOf(content).match(/^(?:\[src terminal:[^\]\n]*\] t\d+\n)?(T\d+) /)?.[1];
	const at = request.messages.findLastIndex(
		(message) => message.role === "user" && marker(message.content) !== undefined,
	);
	return {
		turn: at < 0 ? "" : marker(request.messages[at].content)!,
		replies: request.messages.slice(at + 1).filter((message) => message.role === "assistant").length,
	};
}
