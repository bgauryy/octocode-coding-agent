/**
 * The check behind the `rm` of the agent shells (`shim.ts` starts it for a recursive delete, before the real `rm`): the
 * operands come on stdin, the answer is the exit code (`shared/rm-guard-protocol.ts`), and a refusal goes to stderr. Rust
 * decides (`crates/octocode-core-policy/src/rm_guard.rs`). It stops accidents, such as an empty variable in a path.
 *
 * Arguments: the addon's path (empty when there was none) and how many operands were sent. Built-ins only, and started
 * without the source resolver: every recursive `rm` waits for it.
 */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import type { RmGuardFacts, RustCoreNapiAddon } from "../../core/rust-core/napi-bridge-types.ts";
import { RM_GUARD_ALLOWS, RM_GUARD_ENV, RM_GUARD_REFUSES } from "../shared/rm-guard-protocol.ts";

/** The operands as bytes, since a file name need not be UTF-8. Windows names hold no newline, which `cygpath` prints. */
function operandsFrom(input: Buffer, count: number): Buffer[] {
	const end = process.platform === "win32" ? 0x0a : 0;
	const operands: Buffer[] = [];
	for (let from = 0; from < input.length;) {
		const to = input.indexOf(end, from);
		if (to === -1) break;
		operands.push(input.subarray(from, to));
		from = to + 1;
	}
	if (operands.length !== count) throw new Error(`read ${operands.length} of ${count} names`);
	return operands;
}

/** Without facts (a shell that is no agent's) the home folder and the system folders are still protected. */
function guardFacts(): RmGuardFacts {
	const given = process.env[RM_GUARD_ENV];
	return given ? (JSON.parse(given) as RmGuardFacts) : { home: os.homedir() };
}

/** Why the delete is refused, or undefined. */
function refusal(addonPath: string, count: number): string | undefined {
	if (!addonPath) throw new Error("the Rust runtime octocode-core.node was not found");
	const operands = operandsFrom(readFileSync(0), count);
	const addon = createRequire(import.meta.url)(addonPath) as RustCoreNapiAddon;
	const found = addon.rmRefusal(operands, guardFacts());
	if (!found) return undefined;
	const root = JSON.stringify(found.root);
	const named = found.operand === undefined || found.operand === null ? undefined : operands[found.operand];
	return named
		? `${JSON.stringify(named.toString())} would delete the protected folder ${root}`
		: `these names are everything visible in the protected folder ${root}`;
}

let reason: string | undefined;
try {
	reason = refusal(process.argv[2] ?? "", Number(process.argv[3]));
} catch (error) {
	reason = `this recursive delete could not be checked (${String(error)})`;
}
if (reason !== undefined)
	process.stderr.write(`rm: refused: ${reason}. Nothing was deleted. Check what the path expands to.\n`);
process.exitCode = reason === undefined ? RM_GUARD_ALLOWS : RM_GUARD_REFUSES;
