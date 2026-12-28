import { afterEach, describe, expect, it, vi } from "vitest";
import { kimiCodingOAuth } from "../src/auth/oauth/kimi-coding.ts";
import { openaiChatGPTOAuth } from "../src/auth/oauth/openai-chatgpt.ts";
import { xaiOAuth } from "../src/auth/oauth/xai.ts";
import type { OAuthAuth, OAuthCredential } from "../src/auth/types.ts";

const SECRET = "SECRET-TOKEN-VALUE";
const signal = new AbortController().signal;
const scopes = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct".split(" ");

const providers: { name: string; auth: OAuthAuth; credential: OAuthCredential; rotatesRefresh: boolean }[] = [
	{
		name: "OpenAI ChatGPT",
		auth: openaiChatGPTOAuth,
		credential: {
			type: "oauth",
			access: "old",
			refresh: "old-refresh",
			expires: 0,
			clientId: "oaiapp_x",
			subject: "user-1",
			scopes,
		},
		rotatesRefresh: false,
	},
	{
		name: "xAI",
		auth: xaiOAuth,
		credential: { type: "oauth", access: "old", refresh: "old-refresh", expires: 0 },
		rotatesRefresh: false,
	},
	{
		name: "Kimi Code",
		auth: kimiCodingOAuth,
		credential: { type: "oauth", access: "old", refresh: "old-refresh", expires: 0 },
		rotatesRefresh: true,
	},
];

function respondWith(body: unknown): void {
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } })),
	);
}

describe.each(providers)("$name token response", ({ auth, credential, rotatesRefresh }) => {
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it.each([
		null,
		[],
		{},
		{ access_token: 42, refresh_token: SECRET, expires_in: 60, scope: scopes.join(" ") },
		{ access_token: SECRET, refresh_token: { token: SECRET }, expires_in: 60, scope: scopes.join(" ") },
		{ access_token: SECRET, refresh_token: SECRET, expires_in: -1, scope: scopes.join(" ") },
		{ access_token: SECRET, refresh_token: SECRET, expires_in: "soon", scope: scopes.join(" ") },
		{ access_token: SECRET, refresh_token: SECRET, expires_in: 0, scope: scopes.join(" ") },
	])("rejects a malformed response without leaking its tokens: %j", async (body) => {
		respondWith(body);
		const failure = await auth.refresh(credential, signal).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(failure).toBeInstanceOf(Error);
		expect(String(failure)).not.toContain(SECRET);
		expect(String(failure)).not.toContain("old-refresh");
	});

	it.skipIf(rotatesRefresh)("keeps the previous refresh token when the response does not rotate it", async () => {
		respondWith({ access_token: "new", expires_in: 3600, scope: scopes.join(" ") });
		await expect(auth.refresh(credential, signal)).resolves.toMatchObject({ access: "new", refresh: "old-refresh" });
	});

	it("never stores a credential that is already expired for a short lifetime", async () => {
		const before = Date.now();
		respondWith({ access_token: "new", refresh_token: "r", expires_in: 30, scope: scopes.join(" ") });
		const refreshed = await auth.refresh(credential, signal);
		// The expiry margin is bounded by the lifetime, so a 30 s token is not stored as expired.
		expect(refreshed.expires).toBeGreaterThanOrEqual(before + 27_000);
		expect(refreshed.expires).toBeLessThanOrEqual(Date.now() + 30_000);
	});
});
