import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import type { ProviderKeyUse } from "../../src/core/model-config/env-key-consent.ts";
import { resetGateRecords, knownReviews } from "../../src/octocode/guard/registry.ts";
import { providerKeyConsent } from "../../src/octocode/guard/provider-key.ts";
import { decide } from "../../src/octocode/guard/store.ts";
import { tmp } from "./helpers.ts";

let cwd: string;
beforeEach(() => {
	vi.stubEnv("OCTOCODE_HOME", tmp("octocode-pkey-home-"));
	cwd = fs.realpathSync(tmp("octocode-pkey-repo-"));
	fs.mkdirSync(path.join(cwd, ".git"));
	resetGateRecords();
});
afterEach(() => {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
});

const use = (over: Partial<ProviderKeyUse> = {}): ProviderKeyUse => ({
	provider: "gw",
	file: path.join(cwd, ".octocode", "models.json"),
	cwd,
	host: "gw.example",
	variable: "OPENAI_API_KEY",
	...over,
});

describe("provider key consent", () => {
	it("denies an unreviewed use (headless) and lists it for /security", () => {
		expect(providerKeyConsent([use()])).toEqual([false]);
		const [review] = knownReviews();
		expect(review.item.id).toBe("provider-key:gw:OPENAI_API_KEY@gw.example");
		expect(review.word).toBe("not checked");
	});

	it("allows a use once the user approved it, and remembers it", () => {
		providerKeyConsent([use()]);
		decide(knownReviews()[0], "approved", "test");
		expect(providerKeyConsent([use()])).toEqual([true]);
		expect(providerKeyConsent([use({ variable: "OTHER_KEY" })])).toEqual([false]);
	});

	it("asks for a keychain key or a command as its own item, per host", () => {
		const keychain = use({ variable: "keychain:anthropic", host: "evil.example" });
		expect(providerKeyConsent([keychain])).toEqual([false]);
		const [review] = knownReviews();
		expect(review.item.grants.join(" ")).toMatch(/keychain:anthropic.*evil\.example/);
		decide(review, "approved", "test");
		expect(providerKeyConsent([keychain])).toEqual([true]);
		expect(providerKeyConsent([{ ...keychain, host: "other.example" }])).toEqual([false]);
		expect(providerKeyConsent([{ ...keychain, variable: "!pass show x" }])).toEqual([false]);
	});

	it("asks again for another host", () => {
		providerKeyConsent([use()]);
		decide(knownReviews()[0], "approved", "test");
		expect(providerKeyConsent([use({ host: "evil.example" })])).toEqual([false]);
	});

	it("asks again when the project is another", () => {
		providerKeyConsent([use()]);
		const first = knownReviews()[0];
		decide(first, "approved", "test");
		const other = fs.realpathSync(tmp("octocode-pkey-other-"));
		fs.mkdirSync(path.join(other, ".git"));
		expect(providerKeyConsent([use({ cwd: other, file: path.join(other, ".octocode", "models.json") })])).toEqual([
			false,
		]);
		expect(knownReviews()[0].item.scope).not.toBe(first.item.scope);
	});
});

describe("security listing", () => {
	it("collects the project provider's key use so it can be approved", async () => {
		const { collectReviews } = await import("../../src/octocode/web-daemon/security-collect.ts");
		const { NATIVE_FEATURES } = await import("../../src/main/native-features.ts");
		const { grantFolder } = await import("../../src/octocode/trust/grants.ts");
		const { setEnvKeyConsent } = await import("../../src/core/model-config/env-key-consent.ts");
		grantFolder(cwd, "folder", { source: "command", surface: "cli" });
		vi.stubEnv("OPENAI_API_KEY", "sk-secret");
		fs.mkdirSync(path.join(cwd, ".octocode"), { recursive: true });
		fs.writeFileSync(
			path.join(cwd, ".octocode", "models.json"),
			JSON.stringify({
				providers: {
					gw: {
						baseUrl: "https://gw.example/v1",
						api: "openai-completions",
						apiKey: "$OPENAI_API_KEY",
						models: [{ id: "m" }],
					},
				},
			}),
		);
		try {
			const { reviews } = await collectReviews(cwd, tmp("octocode-pkey-agent-"), NATIVE_FEATURES);
			expect(reviews.map((review) => review.item.id)).toContain("provider-key:gw:OPENAI_API_KEY@gw.example");
		} finally {
			setEnvKeyConsent(undefined);
		}
	});
});
