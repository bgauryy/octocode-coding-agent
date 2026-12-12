import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getApiProvider } from "@octocodeai/octocode-ai/compat";
import { builtinProviders } from "@octocodeai/octocode-ai/providers/all";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ModelConfig } from "../src/core/model-config.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { defaultModelPerProvider, findInitialModel } from "../src/core/model-resolver.ts";
import { refreshInputs } from "../src/core/model-runtime/refresh-reuse.ts";
import { customModelsFiles } from "../src/core/provider-sources/models-files.ts";
import { editModelsProvider } from "../src/core/provider-templates/models-file.ts";
import { createSandbox, type Sandbox, write } from "./discovery/fixtures.ts";
import { BUILTIN_API_NAMES } from "../src/core/model-config/warnings.ts";

let box: Sandbox;
let runtime: ModelRuntime | undefined;
beforeEach(() => {
	box = createSandbox();
});
afterEach(() => {
	runtime?.dispose();
	runtime = undefined;
	box.cleanup();
});
const own = () => join(box.agentDir, "models.json");
const nested = () => join(box.cwd, ".octocode", "agent", "models.json");
const project = () => ({ cwd: box.cwd, isTrusted: () => true });
const host = "https://gateway.example.test/v1";
const entry = { host, api: "openai-completions", models: ["vendor/model"], apiKey: "no-key" };
const save = (path: string, providers: Record<string, unknown>) => write(path, JSON.stringify({ providers }));

it("composes every registered chat transport and keeps the requested host and model identity", async () => {
	const models = BUILTIN_API_NAMES.map((api) => ({ id: "vendor/" + api, api }));
	save(own(), { gateway: { ...entry, models } });
	runtime = await ModelRuntime.create({ allowModelNetwork: false });
	expect(runtime.getAvailableSnapshot().filter((m) => m.provider === "gateway")).toHaveLength(models.length);
	for (const model of models) {
		expect(getApiProvider(model.api)?.streamSimple).toBeTypeOf("function");
		expect(runtime.getModel("gateway", model.id)).toMatchObject({ ...model, baseUrl: host });
	}
	for (const provider of builtinProviders()) {
		for (const model of provider.getModels()) {
			if (model.type && model.type !== "chat") continue;
			expect(BUILTIN_API_NAMES, provider.id).toContain(model.api);
		}
	}
});
it("loads a trusted nested workspace, a legacy home and Pi with matching source labels and precedence", async () => {
	const pi = join(box.piAgentDir, "models.json");
	const legacy = join(box.home, ".octocode", "agent", "models.json");
	const before = refreshInputs(own(), project());
	save(pi, { fromPi: { ...entry, models: [{ id: "pi", contextWindow: 77777 }] } });
	expect(refreshInputs(own(), project())).not.toBe(before);
	save(legacy, { shared: { ...entry, models: { one: { maxTokens: 700 } } } });
	save(nested(), { shared: { host: "https://other.test", authHeader: true, models: ["two"] }, workspace: entry });
	save(join(box.cwd, ".octocode", "models.json"), { workspace: { name: "preferred" } });
	const config = await ModelConfig.load(own(), project());
	expect(config.getError()).toBeUndefined();
	expect(config.getProvider("shared")).toMatchObject({
		baseUrl: host,
		models: [{ id: "one", maxTokens: 700 }, { id: "two" }],
	});
	expect(config.getProvider("shared")?.authHeader).toBeUndefined();
	expect(config.getProvider("workspace")).toMatchObject({ name: "preferred", baseUrl: host });
	expect(config.getProvider("fromPi")?.models?.[0].contextWindow).toBe(77777);
	const files = await customModelsFiles(
		{ ownDir: box.agentDir, piDirs: [box.piAgentDir], project: { cwd: box.cwd, trusted: true } },
		true,
	);
	expect(files.find((f) => f.path === nested())).toMatchObject({
		scope: "project",
		origin: "Octocode",
		details: { workspace: { baseUrl: host, models: ["vendor/model"] } },
	});
	const untrusted = await ModelConfig.load(own(), { cwd: box.cwd, isTrusted: () => false });
	expect(untrusted.getProvider("workspace")).toBeUndefined();
	expect(untrusted.getProvider("shared")?.models).toHaveLength(1);
});
it("uses the explicit env source before Pi auth and respects the selected gateway default", async () => {
	vi.stubEnv("GW_COMPAT_KEY", "local-value");
	save(own(), { gateway: { host, api: entry.api, env: ["GW_COMPAT_KEY"], models: ["a", "b"] } });
	write(join(box.piAgentDir, "auth.json"), JSON.stringify({ gateway: { type: "api_key", key: "pi-value" } }));
	runtime = await ModelRuntime.create({ allowModelNetwork: false });
	expect((await runtime.getAuth("gateway"))?.auth.apiKey).toBe("local-value");
	const result = await findInitialModel({
		scopedModels: [],
		isContinuing: false,
		defaultProvider: "gateway",
		providerModels: { gateway: "b" },
		modelRuntime: runtime,
	});
	expect(result.model).toMatchObject({ provider: "gateway", id: "b", baseUrl: host });
});
it("edits a map without rewriting an unrelated compact provider", async () => {
	save(own(), { one: { ...entry, models: { a: { reasoning: true } } }, other: entry });
	await editModelsProvider(own(), "one", {
		baseUrl: "https://new.test",
		limits: { a: { contextWindow: 6789, maxTokens: 456 } },
	});
	expect(JSON.parse(readFileSync(own(), "utf8")).providers.other).toEqual(entry);
	expect((await ModelConfig.loadFile(own())).getProvider("one")).toMatchObject({
		baseUrl: "https://new.test",
		models: [{ id: "a", reasoning: true, contextWindow: 6789, maxTokens: 456 }],
	});
});
it.each([
	{ host: "https://secret@invalid.test" },
	{ host, baseUrl: "https://secret.test" },
	{ models: { a: { id: "b" } } },
	{ models: { a: null } },
])("rejects ambiguous or unsafe compact input without exposing values", async (invalid) => {
	save(own(), { gateway: { ...entry, ...invalid } });
	const config = await ModelConfig.loadFile(own());
	expect(config.isUnreadable()).toBe(true);
	expect(config.getError()).not.toContain("secret");
});

it.each([".pi/agent", ".octocode/agent", ".pi", ".octocode", "workspace", "workspace-agent", "workspace-pi"])(
	"accepts Pi JSON without conversion in %s",
	async (location) => {
		const file =
			location === "workspace-agent"
				? nested()
				: location === "workspace"
					? join(box.cwd, ".octocode", "models.json")
					: location === "workspace-pi"
						? join(box.cwd, ".pi", "models.json")
						: join(box.home, location, "models.json");
		const source = JSON.stringify({
			$schema: "https://pi.dev/schemas/models.schema.json",
			providers: {
				ollama: {
					baseUrl: "http://localhost:11434/v1",
					api: "openai-completions",
					apiKey: "ollama",
					models: [{ id: "qwen2.5-coder:7b" }],
				},
			},
		});
		write(file, source);
		runtime = await ModelRuntime.create({ project: project(), allowModelNetwork: false });
		expect(runtime.getAvailableSnapshot()).toContainEqual(
			expect.objectContaining({
				provider: "ollama",
				id: "qwen2.5-coder:7b",
				api: "openai-completions",
				baseUrl: "http://localhost:11434/v1",
			}),
		);
		expect(runtime.getProviderDefinitionFile("ollama")).toBe(file);
		expect(readFileSync(file, "utf8")).toBe(source);
	},
);
it("keeps Pi OAuth on the official provider and selects an available plan before a custom API key", async () => {
	const file = join(box.piAgentDir, "auth.json");
	const source = JSON.stringify({
		openai: {
			type: "oauth",
			access: "test-access",
			refresh: "test-refresh",
			expires: Date.now() + 3600000,
			availableModels: [{ id: defaultModelPerProvider.openai }],
		},
	});
	write(file, source);
	save(own(), { gateway: entry });
	runtime = await ModelRuntime.create({ allowModelNetwork: false });
	expect(await runtime.getCredentialKind("openai")).toBe("subscription");
	expect(runtime.getProviderBilling("openai")).toBe("plan");
	expect((await runtime.getAuth("gateway"))?.auth.apiKey).toBe("no-key");
	const selection = await findInitialModel({ scopedModels: [], isContinuing: false, modelRuntime: runtime });
	expect(selection.model?.provider).toBe("openai");
	expect(readFileSync(file, "utf8")).toBe(source);
});

it("does not invent plan access when Pi has no cached ChatGPT models offline", async () => {
	write(
		join(box.piAgentDir, "auth.json"),
		JSON.stringify({
			openai: { type: "oauth", access: "test-access", refresh: "test-refresh", expires: Date.now() + 3600000 },
		}),
	);
	runtime = await ModelRuntime.create({ allowModelNetwork: false });
	expect(runtime.getProviderBilling("openai")).toBe("plan");
	expect(runtime.getAvailableSnapshot().filter((m) => m.provider === "openai")).toHaveLength(0);
});

it("refreshes a Pi model file and its auth file after enabling the source in a running session", async () => {
	const { applyProviderSources, providerSourceGate } = await import("../src/core/provider-sources/index.ts");
	providerSourceGate.set({ pi: false });
	try {
		const file = join(box.piAgentDir, "models.json");
		const auth = join(box.piAgentDir, "auth.json");
		save(file, { piLive: { baseUrl: host, api: entry.api, models: [{ id: "original" }] } });
		write(auth, "{}");
		const live = await ModelRuntime.create({ allowModelNetwork: false });
		runtime = live;
		expect(live.getModel("piLive", "original")).toBeUndefined();
		await applyProviderSources(live, {});
		expect(live.getModel("piLive", "original")).toBeDefined();
		const visible = () =>
			live
				.getAvailableSnapshot()
				.filter((m) => m.provider === "piLive")
				.map((m) => m.id);
		expect(visible()).toEqual([]);
		write(auth, JSON.stringify({ piLive: { type: "api_key", key: "fixture" } }));
		await expect.poll(visible, { timeout: 30000 }).toEqual(["original"]);
		save(file, { piLive: { baseUrl: host, api: entry.api, models: [{ id: "replacement" }] } });
		await expect.poll(visible, { timeout: 30000 }).toEqual(["replacement"]);
		await applyProviderSources(live, { pi: false });
		expect(visible()).toEqual([]);
	} finally {
		providerSourceGate.set({});
	}
}, 75000);

it.each([
	["openai-completions", "/chat/completions", "authorization", "Bearer wire-key"],
	["openai-responses", "/responses", "authorization", "Bearer wire-key"],
	["anthropic-messages", "/messages", "x-api-key", "wire-key"],
	["google-generative-ai", ":streamGenerateContent", "x-goog-api-key", "wire-key"],
])(
	"sends a Pi model through the %s request builder with its own key and headers",
	async (api, route, header, value) => {
		vi.stubEnv("WIRE_TOKEN", "wire-key");
		save(join(box.piAgentDir, "models.json"), {
			wire: {
				baseUrl: host,
				api,
				apiKey: "$WIRE_TOKEN",
				headers: { "x-team": "example" },
				models: [{ id: "wire-model", headers: { "x-model": "custom" } }],
			},
		});
		runtime = await ModelRuntime.create({ allowModelNetwork: false });
		const model = runtime.getModel("wire", "wire-model");
		if (!model) throw new Error("Pi provider unavailable");
		const sent: Request[] = [];
		const result = await runtime.completeSimple(
			model,
			{ messages: [{ role: "user", content: "hello", timestamp: 0 }] },
			{
				maxRetries: 0,
				fetch: async (input, init) => {
					sent.push(new Request(input, init));
					return new Response('{"error":{"message":"fixture refused"}}', {
						status: 400,
						headers: { "content-type": "application/json" },
					});
				},
			},
		);
		expect(sent, result.errorMessage).toHaveLength(1);
		const request = sent[0];
		expect(request.url).toContain(host + "/");
		expect(request.url).toContain(route);
		expect(request.headers.get(header)).toBe(value);
		expect(request.headers.get("x-team")).toBe("example");
		expect(request.headers.get("x-model")).toBe("custom");
		expect(result.stopReason).toBe("error");
	},
);

it("streams a successful reply from a Pi model through the selected default", async () => {
	save(join(box.piAgentDir, "models.json"), {
		local: { baseUrl: host, api: "openai-completions", apiKey: "ollama", models: [{ id: "qwen2.5-coder:7b" }] },
	});
	runtime = await ModelRuntime.create({ allowModelNetwork: false });
	const { model } = await findInitialModel({
		scopedModels: [],
		isContinuing: false,
		defaultProvider: "local",
		modelRuntime: runtime,
	});
	if (!model) throw new Error("Local model missing");
	const bodies: unknown[] = [];
	const reply = await runtime.completeSimple(
		model,
		{ messages: [{ role: "user", content: "ping", timestamp: 1 }] },
		{
			fetch: async (input, init) => {
				bodies.push(await new Request(input, init).json());
				const chunk = {
					id: "chatcmpl-fixture",
					object: "chat.completion.chunk",
					created: 1,
					model: model.id,
					choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
				};
				return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			},
		},
	);
	expect(bodies).toEqual([expect.objectContaining({ model: "qwen2.5-coder:7b", stream: true })]);
	expect(reply.stopReason, reply.errorMessage).toBe("stop");
	expect(reply.content).toContainEqual(expect.objectContaining({ type: "text", text: "pong" }));
});
