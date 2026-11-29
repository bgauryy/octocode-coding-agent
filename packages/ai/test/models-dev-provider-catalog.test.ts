import { describe, expect, it } from "vitest";
import { buildProviderCatalog } from "../scripts/generate-models/provider-catalog.ts";
import { diffOverrides } from "../scripts/generate-models/override-diff.ts";
import { applyUpstreamCorrections } from "../scripts/generate-models/upstream-corrections.ts";
import { processGoogleModels } from "../scripts/generate-models/processors.ts";
import type { ModelsDevCatalog } from "../scripts/generate-models/types.ts";
import type { Api, Model } from "../src/types.ts";

/** A slice of the models.dev snapshot: one provider per way an adapter can (or cannot) speak to it. */
const snapshot: ModelsDevCatalog = {
	acme: {
		id: "acme",
		name: "Acme AI",
		npm: "@ai-sdk/openai-compatible",
		api: "https://api.acme.test/v1",
		env: ["ACME_API_KEY"],
		doc: "https://acme.test/docs",
		models: {},
	},
	meta: {
		id: "meta",
		name: "Meta",
		npm: "@ai-sdk/openai",
		api: "https://api.meta.ai/v1",
		env: ["META_API_KEY"],
		models: {},
	},
	openai: { id: "openai", name: "OpenAI", npm: "@ai-sdk/openai", env: ["OPENAI_API_KEY"], models: {} },
	anthropic: { id: "anthropic", name: "Anthropic", npm: "@ai-sdk/anthropic", env: ["ANTHROPIC_API_KEY"], models: {} },
	togetherai: {
		id: "togetherai",
		name: "Together AI",
		npm: "@ai-sdk/togetherai",
		env: ["TOGETHER_API_KEY"],
		models: {},
	},
	"amazon-bedrock": {
		id: "amazon-bedrock",
		name: "Amazon Bedrock",
		npm: "@ai-sdk/amazon-bedrock",
		env: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
		models: {},
	},
	cohere: { id: "cohere", name: "Cohere", npm: "@ai-sdk/cohere", env: ["COHERE_API_KEY"], models: {} },
	databricks: {
		id: "databricks",
		name: "Databricks",
		npm: "@ai-sdk/openai-compatible",
		api: "https://${DATABRICKS_HOST}/ai-gateway/mlflow/v1",
		env: ["DATABRICKS_HOST", "DATABRICKS_TOKEN"],
		models: {},
	},
	"cloudflare-workers-ai": {
		id: "cloudflare-workers-ai",
		name: "Cloudflare Workers AI",
		npm: "@ai-sdk/openai-compatible",
		api: "https://api.cloudflare.com/client/v4/accounts/${CLOUDFLARE_ACCOUNT_ID}/ai/v1",
		env: ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_KEY"],
		models: {},
	},
	nourl: { id: "nourl", name: "No URL", npm: "@ai-sdk/openai-compatible", env: ["NOURL_KEY"], models: {} },
	bare: { id: "bare", name: "Bare", models: {} },
};

const entry = (id: string) => {
	const found = buildProviderCatalog(snapshot).find((candidate) => candidate.id === id);
	if (!found) throw new Error(`no entry ${id}`);
	return found;
};

describe("models.dev provider catalog", () => {
	it("makes an OpenAI-compatible provider selectable with its base URL, key names and API", () => {
		expect(entry("acme")).toMatchObject({
			api: "openai-completions",
			baseUrl: "https://api.acme.test/v1",
			env: ["ACME_API_KEY"],
			name: "Acme AI",
			doc: "https://acme.test/docs",
		});
		expect(entry("acme").unsupported).toBeUndefined();
	});

	it("maps each SDK package to the adapter that speaks its API", () => {
		expect(entry("anthropic").api).toBe("anthropic-messages");
		expect(entry("amazon-bedrock").api).toBe("bedrock-converse-stream");
		expect(entry("openai").api).toBe("openai-responses");
		// A custom host behind the OpenAI SDK is an OpenAI-compatible server, not the Responses API.
		expect(entry("meta").api).toBe("openai-completions");
	});

	it("resolves a models.dev provider id to the built-in provider Octocode already has", () => {
		expect(entry("togetherai").builtin).toBe("together");
		expect(entry("anthropic").builtin).toBe("anthropic");
		expect(entry("acme").builtin).toBeUndefined();
	});

	it("lists a provider no adapter speaks as unsupported, with the reason", () => {
		expect(entry("cohere")).toMatchObject({ unsupported: expect.stringContaining("@ai-sdk/cohere") });
		expect(entry("cohere").api).toBeUndefined();
		expect(entry("bare").unsupported).toMatch(/no SDK/i);
	});

	it("lists a custom-host provider without a base URL as unsupported", () => {
		expect(entry("nourl").unsupported).toMatch(/base URL/i);
	});

	it("lists a provider whose base URL holds a ${VAR} placeholder as unsupported, naming the variables", () => {
		expect(entry("databricks").unsupported).toBe("base URL needs DATABRICKS_HOST");
		expect(entry("databricks").api).toBeUndefined();
		expect(entry("databricks").baseUrl).toBeUndefined();
	});

	it("keeps a built-in provider with a placeholder URL supported, since Octocode ships its endpoint", () => {
		const workers = entry("cloudflare-workers-ai");
		expect(workers.unsupported).toBeUndefined();
		expect(workers.builtin).toBe("cloudflare-workers-ai");
		expect(workers.baseUrl).toBeUndefined();
	});

	it("is sorted by id, so the generated file is stable", () => {
		const ids = buildProviderCatalog(snapshot).map((candidate) => candidate.id);
		expect(ids).toEqual([...ids].sort());
	});
});

describe("hand-curated overrides", () => {
	const listing = {
		google: {
			models: {
				"gemini-3.1-flash-lite-image": {
					id: "gemini-3.1-flash-lite-image",
					name: "g",
					tool_call: true,
					reasoning: true,
					limit: { context: 1_000_000, output: 65_536 },
					cost: { input: 0.25, output: 30 },
				},
			},
		},
	};

	it("win over what models.dev lists, and the diff names the field, old and new value", () => {
		const models: Model<Api>[] = processGoogleModels(listing);
		const before = structuredClone(models);
		applyUpstreamCorrections(models);
		const own = diffOverrides(before, models).filter((line) => line.startsWith("google/"));
		// models.dev lists no cache-read price; the correction table supplies it and everything else stays upstream's.
		expect(own).toEqual(["google/gemini-3.1-flash-lite-image: cost.cacheRead: 0 -> 0.025"]);
		expect(models[0]?.cost.input).toBe(0.25);
	});

	it("reports a changed value and ignores unchanged ones", () => {
		const base = { id: "x", provider: "p", cost: { input: 1, output: 2 }, contextWindow: 10 } as unknown as Model<Api>;
		const changed = { ...base, cost: { input: 1, output: 3 }, contextWindow: 10 } as Model<Api>;
		expect(diffOverrides([base], [changed])).toEqual(["p/x: cost.output: 2 -> 3"]);
		expect(diffOverrides([base], [structuredClone(base)])).toEqual([]);
	});
});
