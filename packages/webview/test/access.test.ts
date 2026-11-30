// @vitest-environment jsdom
import { LAUNCH_ACCESS_KEY } from "@octocodeai/octocode-contracts";
import { describe, expect, it } from "vitest";
import { bearer, readLaunch, takeAccess } from "../src/access.ts";

describe("launch access", () => {
	it("attaches the token as the only authorization header", () => {
		expect(bearer("secret")).toEqual({ Authorization: "Bearer secret" });
	});
	it("opens the item a launch names, and keeps the view without one", () => {
		expect(readLaunch("#access=t&view=board&item=B12")?.hash).toBe("#B12");
		expect(readLaunch("#access=t&item=B12/edit")?.hash).toBe("#board");
		expect(readLaunch("#access=t&view=activity")?.hash).toBe("#activity");
	});
	it("leaves a hash without a launch token untouched", () => {
		expect(readLaunch("#board")).toBeNull();
	});
	it("takes the token the launch door left in session storage when the page opens on a plain route", () => {
		for (const route of ["#B12", "#activity"]) {
			sessionStorage.setItem(LAUNCH_ACCESS_KEY, `door-token-${route}`);
			location.hash = route;
			expect(takeAccess(), route).toBe(`door-token-${route}`);
			expect(location.hash, route).toBe(route);
		}
	});
	it("moves a token that arrived in the fragment into session storage and off the address", () => {
		location.hash = "#access=fragment-token&view=board&item=B12";
		expect(takeAccess()).toBe("fragment-token");
		expect(sessionStorage.getItem(LAUNCH_ACCESS_KEY)).toBe("fragment-token");
		expect(location.hash).toBe("#B12");
		expect(location.href).not.toContain("fragment-token");
	});
});
