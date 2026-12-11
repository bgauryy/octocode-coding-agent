/**
 * Model policy is decided by the Rust planner, which the app registers at startup. A test of `packages/ai` registers the
 * same planner through the addon (`target/release/octocode-core.node`, built by `yarn build:rust`).
 *
 * Without the addon nothing is registered: a test that needs a plan then fails with `ModelPlannerMissingError`, which
 * names the build step. There is no TypeScript stand-in, so a passing run always exercised the Rust decisions. Every
 * request through an adapter needs a plan (the output limit is planned for every protocol); only a test that builds no
 * request runs without the addon.
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { type ModelPlanner, setModelPlanner } from "../../src/model-planner.ts";
import { type DecodedSseEvent, setSseDecoderFactory } from "../../src/utils/sse-decoder.ts";

const addonPath = fileURLToPath(new URL("../../../../target/release/octocode-core.node", import.meta.url));

if (existsSync(addonPath)) {
	const addon = createRequire(import.meta.url)(addonPath) as {
		modelPlan(kind: string, factsJson: string): string;
		NapiSseDecoder: new () => {
			push(chunk: Uint8Array): DecodedSseEvent[];
			finish(): DecodedSseEvent | null;
		};
	};
	const planner: ModelPlanner = {
		plan: (kind, facts) => JSON.parse(addon.modelPlan(kind, JSON.stringify(facts))) as never,
	};
	setModelPlanner(planner);
	setSseDecoderFactory(() => {
		const decoder = new addon.NapiSseDecoder();
		return {
			push: (chunk) => decoder.push(chunk),
			finish: () => {
				const last = decoder.finish();
				return last ? [last] : [];
			},
		};
	});
}
