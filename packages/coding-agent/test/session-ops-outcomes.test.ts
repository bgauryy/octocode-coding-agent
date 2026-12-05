import { describe, expect, it, vi } from "vitest";
import { RELOAD, RENAME, NEW_SESSION, SUBMIT } from "../src/core/session-ops/outcomes.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { listByScope } from "../src/core/session-ops/session-list.ts";

describe("session-ops outcomes", () => {
	it("words each outcome once for both screens", () => {
		expect(RENAME.set("a", true)).toBe("Session name set: a · kept once the session has a message");
		expect(RENAME.set("a", false)).toBe("Session name set: a");
		expect(NEW_SESSION.started("x")).toContain('"x" was not saved');
		expect(NEW_SESSION.started(undefined)).toBe("New session started");
		expect(RELOAD.failed(new Error("boom"))).toBe("Reload failed: boom");
		expect(SUBMIT.startupHold("Esc")).toBe("Sends when startup finishes · Esc cancels");
		expect(SUBMIT.startupHold(undefined)).toBe("Sends when startup finishes");
	});
});

describe("listByScope", () => {
	const manager = (usesDefault: boolean) => ({
		getCwd: () => "/work",
		getSessionDir: () => "/dir",
		usesDefaultSessionDir: () => usesDefault,
	});
	it("lists this folder, or all sessions in the default or the custom dir", async () => {
		const list = vi.spyOn(SessionManager, "list").mockResolvedValue([]);
		const listAll = vi.spyOn(SessionManager, "listAll").mockResolvedValue([]);
		await listByScope(manager(true), "current");
		expect(list).toHaveBeenCalledWith("/work", "/dir", undefined, undefined);
		await listByScope(manager(true), "all");
		expect(listAll).toHaveBeenLastCalledWith(undefined, undefined);
		await listByScope(manager(false), "all");
		expect(listAll).toHaveBeenLastCalledWith("/dir", undefined, undefined);
		vi.restoreAllMocks();
	});
});
