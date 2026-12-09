import type { createConfiguration } from "../../configuration/index.ts";

/**
 * The retired `/harness enable|disable` as the `/settings` line that replaces it. A word that is an id already
 * (`kind:name`) stays; a bare name resolves through the catalog when exactly one entry has that name.
 */
export async function switchMoved(
	action: string,
	words: readonly string[],
	catalog: ReturnType<typeof createConfiguration>,
): Promise<string> {
	const local = words.some((word) => word === "--local" || word === "--project");
	const force = words.includes("--force");
	const ids: string[] = [];
	const unresolved: string[] = [];
	for (const word of words.filter((candidate) => !candidate.startsWith("--"))) {
		if (word.includes(":")) {
			ids.push(word);
			continue;
		}
		const named = (await catalog.list({ text: word })).filter(
			(entry) => entry.id.slice(entry.id.indexOf(":") + 1).toLowerCase() === word.toLowerCase(),
		);
		// `claude` names a harness and its hooks row alike: the harness is what a bare name meant.
		const harnesses = named.filter((entry) => entry.kind === "harness");
		const pick = named.length === 1 ? named : harnesses.length === 1 ? harnesses : [];
		if (pick.length === 1) ids.push(pick[0].id);
		else unresolved.push(word);
	}
	const flags = `${local ? " --local" : ""}${force ? " --force" : ""}`;
	const head = `/harness ${action} moved to /settings.`;
	if (unresolved.length)
		return `${head} ${unresolved.map((word) => `"${word}"`).join(", ")} needs an id (kind:name, such as harness:claude, hook:<id>, plugin:<id>, skill:<name>, mcp:<name>): /settings list <name> shows the ids.${ids.length ? ` Run /settings ${action} ${ids.join(" ")}${flags} for the rest.` : ""}`;
	if (!ids.length) return `${head} Run /settings ${action} <id>... (/settings list shows the ids).`;
	return `${head} Run /settings ${action} ${ids.join(" ")}${flags}.`;
}
