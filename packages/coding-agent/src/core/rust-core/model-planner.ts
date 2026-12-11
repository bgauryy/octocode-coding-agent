import { type ModelPlanner, setModelPlanner, setSseDecoderFactory } from "@octocodeai/octocode-ai";
import { type RustCoreNapiAddon, requireRustCoreNapi } from "./napi-bridge.ts";

/**
 * The model planner backed by the Rust addon: facts go in as JSON, the plan comes back as JSON. The addon loads on the
 * first plan, so a process that never sends a model request needs none. Every request sent through `packages/ai`
 * asks the planner, so a missing addon fails the request with `RustRuntimeMissingError` (there is no TypeScript copy
 * of the decisions to fall back to).
 */
export function createRustModelPlanner(load: () => RustCoreNapiAddon = requireRustCoreNapi): ModelPlanner {
	return {
		plan: (kind, facts) => JSON.parse(load().modelPlan(kind, JSON.stringify(facts))) as never,
	};
}

/** Registers the Rust planner and the Rust SSE decoder for every `packages/ai` adapter in this process. Idempotent. */
export function registerRustModelPlanner(): void {
	setModelPlanner(createRustModelPlanner());
	setSseDecoderFactory(() => {
		const decoder = new (requireRustCoreNapi().NapiSseDecoder)();
		return {
			push: (chunk) => decoder.push(chunk),
			finish: () => {
				const last = decoder.finish();
				return last ? [last] : [];
			},
		};
	});
}
