import { describe, expect, it } from "vitest";
import { loadRustCoreNapi } from "../../src/core/rust-core/napi-bridge.ts";

interface PathLockInfo {
	path: string;
	owner: string;
	reason: string;
}
interface TeamCoordinator {
	lockPaths(agentId: string, paths: string[], reason: string): { acquired: boolean; conflicts: PathLockInfo[] };
	unlockPaths(agentId: string, paths?: string[] | null): number;
	listLocks(): PathLockInfo[];
	sendMessage(from: string, to: string, payloadJson: string): number;
	drainMessages(agentId: string): { id: number; from: string; to: string; payloadJson: string }[];
}

const addon = loadRustCoreNapi() as unknown as { TeamCoordinatorHandle?: new () => TeamCoordinator } | undefined;
const Handle = addon?.TeamCoordinatorHandle;
const maybe = Handle ? describe : describe.skip;

maybe("rust napi TeamCoordinatorHandle", () => {
	const make = (): TeamCoordinator => new (Handle as new () => TeamCoordinator)();

	it("acquires all paths atomically", () => {
		const c = make();
		expect(c.lockPaths("a", ["/w/x.ts", "/w/y.ts"], "edit")).toEqual({ acquired: true, conflicts: [] });
		expect(c.listLocks().map((l) => l.path)).toEqual(["/w/x.ts", "/w/y.ts"]);
	});

	it("rejects conflicts and acquires nothing", () => {
		const c = make();
		c.lockPaths("a", ["/w/x.ts"], "edit");
		const res = c.lockPaths("b", ["/w/free.ts", "/w/x.ts"], "other");
		expect(res.acquired).toBe(false);
		expect(res.conflicts).toEqual([{ path: "/w/x.ts", owner: "a", reason: "edit" }]);
		expect(c.listLocks().map((l) => l.owner)).toEqual(["a"]);
	});

	it("detects directory ancestor/descendant overlap but not sibling prefixes", () => {
		const c = make();
		c.lockPaths("a", ["/w/dir/"], "dir");
		expect(c.lockPaths("b", ["/w/dir/file.ts"], "f").acquired).toBe(false);
		expect(c.lockPaths("b", ["/w/dir2/file.ts"], "f").acquired).toBe(true);
		expect(c.lockPaths("c", ["/w"], "root").acquired).toBe(false);
	});

	it("lets the owner relock", () => {
		const c = make();
		c.lockPaths("a", ["/w/x.ts"], "one");
		expect(c.lockPaths("a", ["/w/x.ts"], "two").acquired).toBe(true);
	});

	it("unlocks named paths, all paths, and only own paths", () => {
		const c = make();
		c.lockPaths("a", ["/w/1", "/w/2", "/w/3"], "r");
		expect(c.unlockPaths("b", ["/w/1"])).toBe(0);
		expect(c.unlockPaths("a", ["/w/1"])).toBe(1);
		expect(c.unlockPaths("a", null)).toBe(2);
		expect(c.listLocks()).toEqual([]);
		expect(c.lockPaths("b", ["/w/1"], "r").acquired).toBe(true);
	});

	it("sends and drains mailbox messages in order with monotonic ids", () => {
		const c = make();
		const a = c.sendMessage("a", "b", '{"n":1}');
		const b = c.sendMessage("c", "b", '{"n":2}');
		c.sendMessage("a", "z", "{}");
		expect(b).toBeGreaterThan(a);
		const got = c.drainMessages("b");
		expect(got.map((m) => m.payloadJson)).toEqual(['{"n":1}', '{"n":2}']);
		expect(got[0]).toMatchObject({ id: a, from: "a", to: "b" });
		expect(c.drainMessages("b")).toEqual([]);
		expect(c.drainMessages("z")).toHaveLength(1);
	});
});
