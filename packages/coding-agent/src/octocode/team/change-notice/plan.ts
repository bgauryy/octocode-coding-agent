import {
	type ChangeNoticeFacts,
	type ChangeNoticePlan,
	parseChangeNoticePlan,
} from "@octocodeai/octocode-contracts/change-notice";
import { type RustCoreNapiAddon, requireRustCoreNapi } from "../../../core/rust-core/napi-bridge.ts";

/**
 * The Rust change-notice rule (`crates/octocode-core-loop/src/change_notice.rs`): facts in, plan out, synchronously.
 * There is no TypeScript copy, so a missing addon throws `RustRuntimeMissingError`.
 */
export function changeNoticePlan(
	facts: ChangeNoticeFacts,
	load: () => RustCoreNapiAddon = requireRustCoreNapi,
): ChangeNoticePlan {
	return parseChangeNoticePlan(JSON.parse(load().changeNoticePlan(JSON.stringify(facts))));
}
