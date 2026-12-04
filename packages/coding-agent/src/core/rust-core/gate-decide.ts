import type { GateAnswer, GateQuestion } from "@octocodeai/octocode-contracts/gate-question";
import { type RustCoreNapiAddon, requireRustCoreNapi } from "./napi-bridge.ts";

/**
 * The Rust permission judge's decision for one family of the pipeline (`permission/judge.ts`): the question and the facts
 * go in as JSON, the answer comes back as JSON, synchronously. The addon loads on the first question. There is no
 * TypeScript copy of these decisions, so a missing addon throws `RustRuntimeMissingError` and the call is not allowed.
 * The reply text for an answer is rendered by the caller; Rust returns a reason code and parameters.
 */
export function gateDecide(question: GateQuestion, load: () => RustCoreNapiAddon = requireRustCoreNapi): GateAnswer {
	return JSON.parse(load().gateDecide(JSON.stringify(question))) as GateAnswer;
}
