/** @vitest-environment jsdom */
import { afterEach, expect, it, vi } from "vitest";
import type { DocsIndex } from "@octocodeai/octocode-contracts/docs";
import { createDocsApi } from "../src/app/live/docs-api.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	history.replaceState(null, "", "/");
});

const list = (title: string): DocsIndex => ({
	docs: [{ path: `${title}.md`, kind: "plan", topic: "", title, updated: "2026-11-29T00:00:00.000Z", bytes: 1 }],
	truncated: false,
	tmp: false,
});

interface Answer {
	status: number;
	etag?: string;
	body?: unknown;
}

/** A host answering in turn; records each request's URL and If-None-Match. */
function host(...answers: Answer[]) {
	const seen: { url: string; ifNoneMatch: string | null }[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, options: RequestInit) => {
			seen.push({ url, ifNoneMatch: new Headers(options.headers).get("if-none-match") });
			const answer = answers.shift()!;
			return {
				ok: answer.status >= 200 && answer.status < 300,
				status: answer.status,
				headers: new Headers(answer.etag ? { etag: answer.etag } : {}),
				json: async () => {
					if (answer.body === undefined) throw new SyntaxError("Unexpected end of JSON input");
					return answer.body;
				},
			};
		}),
	);
	return seen;
}

it("keeps the last Docs list and revalidates it with its ETag, reusing it on 304 and replacing it on 200", async () => {
	history.replaceState(null, "", "/w/docs-a/");
	const seen = host(
		{ status: 200, etag: 'W/"1"', body: list("first") },
		{ status: 304, etag: 'W/"1"' },
		{ status: 200, etag: 'W/"2"', body: list("second") },
	);
	const api = createDocsApi("token");
	expect(api.cachedDocs(false)).toBeUndefined();
	expect(await api.docs(false)).toEqual(list("first"));
	expect(api.cachedDocs(false)).toEqual(list("first"));
	expect(await api.docs(false)).toEqual(list("first"));
	expect(await api.docs(false)).toEqual(list("second"));
	expect(api.cachedDocs(false)).toEqual(list("second"));
	expect(seen.map((request) => request.ifNoneMatch)).toEqual([null, 'W/"1"', 'W/"1"']);
	expect(seen[0].url).toBe("/r/docs-a/api/docs");
});

it("keeps one list per workspace and per scratch choice", async () => {
	history.replaceState(null, "", "/w/docs-b/");
	const seen = host({ status: 200, etag: 'W/"b"', body: list("b") }, { status: 200, etag: 'W/"c"', body: list("c") });
	const api = createDocsApi("token");
	await api.docs(false);
	expect(api.cachedDocs(true)).toBeUndefined();
	history.replaceState(null, "", "/w/docs-c/");
	expect(api.cachedDocs(false)).toBeUndefined();
	await api.docs(false);
	expect(seen.map((request) => request.ifNoneMatch)).toEqual([null, null]);
	expect(api.cachedDocs(false)).toEqual(list("c"));
	history.replaceState(null, "", "/w/docs-b/");
	expect(api.cachedDocs(false)).toEqual(list("b"));
});

it("refuses a 304 when it holds no list for that request", async () => {
	history.replaceState(null, "", "/w/docs-d/");
	host({ status: 304, etag: 'W/"1"' });
	await expect(createDocsApi("token").docs(false)).rejects.toThrow("Could not load documents");
});
