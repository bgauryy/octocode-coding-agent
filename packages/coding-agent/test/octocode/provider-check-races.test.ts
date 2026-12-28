import { expect, it, vi } from "vitest";
import type { Api, Model } from "@octocodeai/octocode-ai";
import { ProviderHealth, checkProviders } from "../../src/octocode/subagents/provider-health.ts";
const models = ["first", "second"].map((id) => ({ provider: "one", id }) as Model<Api>);
it("invalidates an in-flight result on credential replacement, cancels the request and never probes a sibling", async () => {
	const health = new ProviderHealth();
	const reply = Promise.withResolvers<never>();
	const started = Promise.withResolvers<AbortSignal>();
	const registry = {
		streamSimple: vi.fn((_m: unknown, _c: unknown, o?: { signal?: AbortSignal }) => {
			started.resolve(o!.signal!);
			return { result: () => reply.promise } as never;
		}),
	};
	const work = checkProviders(registry, [models], health, undefined, "/work");
	const signal = await started.promise;
	health.credentialChanged("one");
	reply.resolve({ stopReason: "error", errorMessage: "403 You do not have access to model first" } as never);
	await work;
	expect(health.get("one")).toBeUndefined();
	expect(registry.streamSimple).toHaveBeenCalledTimes(1);
	expect(signal.aborted).toBe(true);
});
it("does not replace a newer successful check or run with an older refusal", async () => {
	for (const source of ["check", "run"]) {
		const health = new ProviderHealth();
		const reply = Promise.withResolvers<never>(),
			started = Promise.withResolvers<void>();
		const work = checkProviders(
			{
				streamSimple: () => {
					started.resolve();
					return { result: () => reply.promise } as never;
				},
			},
			[models[0]],
			health,
			undefined,
			"/work",
		);
		await started.promise;
		if (source === "run") health.noteRun("one/first");
		else
			await checkProviders(
				{ streamSimple: () => ({ result: async () => ({ stopReason: "stop" }) }) as never },
				[models[0]],
				health,
				undefined,
				"/work",
			);
		reply.resolve({ stopReason: "error", errorMessage: "401 Incorrect API key provided" } as never);
		await work;
		expect(health.get("one")).toMatchObject({ ok: true, via: source });
	}
});
