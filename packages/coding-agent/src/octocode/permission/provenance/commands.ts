import { formatAgo } from "../../shared/format.ts";
import { commandAtom } from "./keys.ts";

/** Command keys kept per session. */
const MAX_COMMAND_KEYS = 4096;

/**
 * Command-shaped segments of untrusted text (`commandAtoms`) and the source each came from, oldest dropped first at
 * `MAX_COMMAND_KEYS`. Kept apart from the shingle index so these keys never evict its windows. A short injected command
 * ("run: rm -rf .") never makes a shingle run, so a shell command is also matched whole here.
 */
export class CommandIndex {
	private readonly keys = new Map<number, number>();

	remember(key: number, source: number): void {
		this.keys.delete(key);
		this.keys.set(key, source);
		if (this.keys.size > MAX_COMMAND_KEYS) this.keys.delete(this.keys.keys().next().value!);
	}

	/** The source id of untrusted text that held `command` as a whole segment, else undefined. */
	sourceOf(command: string): number | undefined {
		return this.keys.get(commandAtom(command));
	}

	/**
	 * The hit for a shell command that is one of the remembered segments whole: its source from `lookup`, unless that
	 * source is not untrusted or `allowed` lets its subagent through.
	 */
	hit(
		command: string,
		lookup: (id: number) => { kind: string; label: string; at: number; agent?: string } | undefined,
		allowed: ((agent: string) => boolean) | undefined,
		now: number,
	): { why: string; agent?: string } | undefined {
		const id = this.sourceOf(command);
		const source = id === undefined ? undefined : lookup(id);
		if (!source || source.kind !== "untrusted" || (source.agent !== undefined && allowed?.(source.agent)))
			return undefined;
		return {
			why: `is a command first seen in ${source.label} (${formatAgo(now - source.at)})`,
			...(source.agent ? { agent: source.agent } : {}),
		};
	}

	clear(): void {
		this.keys.clear();
	}
}
