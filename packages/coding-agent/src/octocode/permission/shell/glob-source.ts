import type { Node } from "web-tree-sitter";
import { parseBash } from "../bash-syntax.ts";

/** What an unquoted here-document body runs: its command substitutions, `$(…)` and backticks, whose words the shell expands. */
function bodyRuns(body: Node): string {
	const substitutions = body
		.descendantsOfType("command_substitution")
		.flatMap((node) => (node === null ? [] : [node.text]));
	const backticks = [...body.text.matchAll(/`([^`]*)`/g)].map((match) => match[1]);
	return [...substitutions, ...backticks].join("\n");
}

/**
 * `command` without the here-document bodies, which the shell reads as data and expands no glob in: a quoted delimiter's
 * body (`<<'EOF'`) goes whole, an unquoted one keeps only what it runs (`bodyRuns`). The command as given when it does not parse.
 */
export function withoutHeredocBodies(command: string): string {
	return (
		parseBash(command, (root) => {
			let out = "";
			let from = 0;
			for (const redirect of root.descendantsOfType("heredoc_redirect")) {
				const body = redirect?.children.find((child) => child?.type === "heredoc_body");
				if (!redirect || !body) continue;
				const start = redirect.children.find((child) => child?.type === "heredoc_start")?.text ?? "";
				const at = command.indexOf(body.text, from);
				if (at < 0) continue;
				out += `${command.slice(from, at)}${/['"\\]/.test(start) ? "" : bodyRuns(body)}\n`;
				from = at + body.text.length;
			}
			return out + command.slice(from);
		}) ?? command
	);
}
