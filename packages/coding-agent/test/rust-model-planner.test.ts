/**
 * The app decides Anthropic model policy in Rust: every model runtime registers the addon's planner for packages/ai,
 * and a missing addon fails the request that needs a plan instead of deciding in TypeScript.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { type CredentialStore, getModelPlanner, setModelPlanner } from "@octocodeai/octocode-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { createRustModelPlanner } from "../src/core/rust-core/model-planner.ts";
import { RustRuntimeMissingError } from "../src/core/rust-core/napi-bridge.ts";

const FIXTURES = fileURLToPath(new URL("../../../crates/octocode-core-ai/fixtures/plans/anthropic/", import.meta.url));
const KINDS = ["anthropic-cache", "anthropic-thinking", "anthropic-request", "output-limit"] as const;

const sample = (kind: string) =>
	readFileSync(`${FIXTURES}${kind}.ndjson`, "utf8")
		.split("\n")
		.filter(Boolean)
		.filter((_, index) => index % 97 === 0)
		.map((line) => JSON.parse(line) as { case: string; input: never; plan: unknown });

describe("the Rust model planner", () => {
	const registered = getModelPlanner();
	beforeEach(() => setModelPlanner(undefined));
	afterEach(() => setModelPlanner(registered));

	it("returns, through the addon, the plan each fixture line names", () => {
		const planner = createRustModelPlanner();
		for (const kind of KINDS) {
			const rows = sample(kind);
			expect(rows.length, kind).toBeGreaterThan(1);
			for (const row of rows) expect(planner.plan(kind, row.input), `${kind}: ${row.case}`).toEqual(row.plan);
		}
	});

	it("fails the request that needs a plan when the addon is missing", () => {
		const planner = createRustModelPlanner(() => {
			throw new RustRuntimeMissingError();
		});
		const row = sample("output-limit")[0];
		expect(() => planner.plan("output-limit", row.input)).toThrow(RustRuntimeMissingError);
	});

	it("is registered by every model runtime, before the first request", async () => {
		expect(getModelPlanner()).toBeUndefined();
		const credentials: CredentialStore = {
			get: async () => undefined,
			set: async () => {},
			delete: async () => {},
			list: async () => [],
		} as unknown as CredentialStore;
		await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });
		expect(getModelPlanner()).toBeDefined();
	});
});
