/**
 * The shell command a `wait` call carries (`on` with event `check.result` and a `filter.command`, beside a `check` question or
 * not), or undefined. The one reader the permission pipeline (`tool-gates.ts`) and plan mode (`plan/gate.ts`) share from this
 * leaf, so a command in a wait is decided as the bash call it is. A leaf module: it imports nothing.
 */
function filterCommand(entry: unknown): string | undefined {
	const filter = (entry as { filter?: unknown } | null | undefined)?.filter;
	const command = typeof filter === "object" && filter !== null ? (filter as { command?: unknown }).command : undefined;
	return typeof command === "string" && command.trim() ? command : undefined;
}

/**
 * Every shell command a `notify` call carries: top-level `filter.command` and each `items[].filter.command`, in order.
 * A leaf module: it imports nothing.
 */
export function untilCommands(input: unknown): string[] {
	const commands: string[] = [];
	const top = filterCommand(input);
	if (top) commands.push(top);
	const items = (input as { items?: unknown } | null | undefined)?.items;
	if (Array.isArray(items)) {
		for (const item of items) {
			const cmd = filterCommand(item);
			if (cmd) commands.push(cmd);
		}
	}
	return commands;
}

export function untilCommand(input: unknown): string | undefined {
	return untilCommands(input)[0];
}
