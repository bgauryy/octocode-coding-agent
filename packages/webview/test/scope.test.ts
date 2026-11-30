import { expect, it } from "vitest";
import { WORKSPACE_ROUTES } from "@octocodeai/octocode-contracts";
import { legacyScopeUrl, pageScope, scopedRoute, workspaceUrl } from "../src/scope.ts";

it("keeps host routes unchanged when the page has no daemon scope", () => {
	expect(pageScope("")).toBeUndefined();
	expect(scopedRoute(WORKSPACE_ROUTES.application, "")).toBe("/api/application");
	expect(scopedRoute(WORKSPACE_ROUTES.live, "?other=1")).toBe("/api/backlogs/live");
});

it("prefixes every route with the session or repository the page is bound to", () => {
	expect(pageScope("?s=abc-123")).toEqual({ kind: "session", id: "abc-123" });
	expect(scopedRoute(WORKSPACE_ROUTES.application, "?s=abc-123")).toBe("/s/abc-123/api/application");
	expect(scopedRoute(WORKSPACE_ROUTES.reports, "?r=0123abcd")).toBe("/r/0123abcd/api/reports");
	expect(scopedRoute(WORKSPACE_ROUTES.live, "?s=abc&r=zzz")).toBe("/s/abc/api/backlogs/live");
});

it("ignores a scope that is not a plain identifier, so a query cannot reach another path", () => {
	for (const search of ["?s=../etc", "?s=a/b", "?s=", "?r=%2e%2e%2f", `?s=${"x".repeat(200)}`, "?s=a%20b"]) {
		expect(pageScope(search), search).toBeUndefined();
		expect(scopedRoute("/api/backlogs", search)).toBe("/api/backlogs");
	}
});

it("reads a workspace scope from the path: /w/<id>/ maps to /r/<id>/api", () => {
	expect(pageScope("/w/ws-1/")).toEqual({ kind: "repo", id: "ws-1" });
	expect(pageScope("/w/ws-1")).toEqual({ kind: "repo", id: "ws-1" });
	expect(scopedRoute(WORKSPACE_ROUTES.backlogs, "/w/ws-1/")).toBe("/r/ws-1/api/backlogs");
	expect(scopedRoute(WORKSPACE_ROUTES.live, "/w/ws-1/s/abc/")).toBe("/s/abc/api/backlogs/live");
	// A session launch keeps `/?s=`; it wins over a path that names no session.
	expect(pageScope("/?s=abc")).toEqual({ kind: "session", id: "abc" });
	for (const where of ["/w/", "/w/../", "/w/./", "/w/../x/", "/w/a%2Fb/", "/x/ws-1/", "/settings", "/w"]) {
		expect(pageScope(where), where).toBeUndefined();
	}
});

it("rewrites a legacy ?r= link to the workspace path and leaves other addresses alone", () => {
	expect(legacyScopeUrl("/", "?r=ws-1", "#board")).toBe("/w/ws-1/#board");
	expect(legacyScopeUrl("/", "?r=ws-1&x=1", "#B12")).toBe("/w/ws-1/?x=1#B12");
	expect(legacyScopeUrl("/", "?s=abc", "#activity")).toBeUndefined();
	expect(legacyScopeUrl("/", "?r=../etc", "")).toBeUndefined();
	expect(legacyScopeUrl("/w/ws-1/", "?r=other", "")).toBeUndefined();
});

it("keeps the view and drops item and filter state when switching workspaces", () => {
	expect(workspaceUrl("ws-2", "#table?state=todo&assignee=me")).toBe("/w/ws-2/#table");
	expect(workspaceUrl("ws-2", "#B12")).toBe("/w/ws-2/#board");
	expect(workspaceUrl("ws-2", "#new")).toBe("/w/ws-2/#board");
	expect(workspaceUrl("ws-2", "")).toBe("/w/ws-2/#board");
	expect(workspaceUrl("a b", "#docs")).toBe("/w/a%20b/#docs");
});
