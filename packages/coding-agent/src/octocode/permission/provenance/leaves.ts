import { isRecord } from "@octocodeai/octocode-contracts/guards";

/** Argument keys that are not an action: the model's own explanation of a call. */
const NOT_ACTION = new Set(["reason", "reasoning", "oldText"]);

export const str = (value: unknown): string | undefined =>
	typeof value === "string" && value !== "" ? value : undefined;

/** The string leaves of a tool's arguments, minus keys that explain rather than act. */
export function leaves(value: unknown, out: string[] = []): string[] {
	if (typeof value === "string") out.push(value);
	else if (Array.isArray(value)) for (const item of value) leaves(item, out);
	else if (isRecord(value))
		for (const [key, item] of Object.entries(value)) if (!NOT_ACTION.has(key)) leaves(item, out);
	return out;
}
