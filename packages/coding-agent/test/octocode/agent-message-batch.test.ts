import { describe, expect, it, vi } from "vitest";
import { registerSendMessageTool } from "../../src/octocode/team/tools/messages.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

const member = (id: string) => ({ id, role: id, pid: process.pid, parentId: undefined });

/** The real sendMessage tool over a team that numbers each delivery and refuses an unknown recipient. */
function sender(starter = true) {
	const fake = fakeHost();
	let next = 0;
	const send = vi.fn(async (to: string | undefined, _text: string, _options: Record<string, unknown>) => {
		if (to === "nobody") return { error: "No agent nobody." };
		next++;
		return { sent: [String(to)], id: next };
	});
	const team = {
		members: () => [member("me"), member("kid-a"), member("kid-b")],
		patiently: async (fn: () => unknown) => fn(),
		join: () => member("me"),
		send,
	} as never;
	let tool: any;
	registerSendMessageTool(
		fake.api,
		team,
		(registered) => (tool = registered),
		undefined,
		starter ? ({} as never) : undefined,
	);
	const run = (args: Record<string, unknown>) =>
		tool.execute("c", { reason: "tell", ...args }, undefined, undefined, fakeCtx({ cwd: "/" }));
	return { run, send, tool };
}

const text = (result: { content: Array<{ type: string; text?: string }> }) =>
	result.content.map((part) => part.text ?? "").join("\n");

describe("sendMessage to a list of recipients", () => {
	it("sends the message to each recipient in order, one line each, with the shared fields", async () => {
		const { run, send } = sender();
		const result = await run({ to: ["kid-a", "kid-b"], message: "go", replyRequired: true });
		expect(send.mock.calls.map(([to, body, options]) => [to, body, options.replyRequired])).toEqual([
			["kid-a", "go", true],
			["kid-b", "go", true],
		]);
		const lines = text(result).split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toContain("kid-a");
		expect(lines[1]).toContain("kid-b");
	});

	it.each([false, true])(
		"stops on cancellation and preserves delivered receipts (interrupted send: %s)",
		async (inFlight) => {
			const { send, tool } = sender();
			const controller = new AbortController();
			send.mockImplementationOnce(async () => {
				if (!inFlight) controller.abort();
				return { sent: ["kid-a"], id: 1 };
			});
			send.mockImplementationOnce(async () => {
				controller.abort();
				throw new Error("delivery interrupted");
			});
			const call = tool.execute(
				"c",
				{ to: ["kid-a", "kid-b", "kid-c"], message: "go" },
				controller.signal,
				undefined,
				fakeCtx({ cwd: "/" }),
			);
			await expect(call).rejects.toMatchObject({
				name: "AbortError",
				result: {
					isError: true,
					details: {
						operation: "sendMessage",
						applied: 1,
						refused: 0,
						uncertain: inFlight ? 1 : 0,
						notAttempted: inFlight ? 1 : 2,
						outcomes: expect.arrayContaining([
							expect.objectContaining({ status: "applied", text: "Sent #1 to kid-a." }),
						]),
					},
				},
			});
			expect(send).toHaveBeenCalledTimes(inFlight ? 2 : 1);
		},
	);

	it("reports a failed recipient on its line and still sends the rest", async () => {
		const { run, send } = sender();
		const result = await run({ to: ["nobody", "kid-a", "kid-b"], message: "hi" });
		const lines = text(result).split("\n");
		expect(lines[0]).toMatch(/error: .*nobody/u);
		expect(lines[1]).toContain("kid-a");
		expect(send).toHaveBeenCalledTimes(3);
	});

	it("fails the call when every recipient fails, and refuses an empty list or an item with a list", async () => {
		const { run, send } = sender();
		await expect(run({ to: ["nobody", "nobody"], message: "x" })).rejects.toThrow(/nobody/u);
		await expect(run({ to: [], message: "x" })).rejects.toThrow(/empty/u);
		await expect(run({ to: ["kid-a", "kid-b"], message: "x", item: "B1" })).rejects.toThrow(/single recipient/u);
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("keeps the single-recipient form and a one-element list the same", async () => {
		const { run, send } = sender();
		expect(text(await run({ to: "kid-a", message: "hi" }))).toBe("Sent #1 to kid-a.");
		expect(text(await run({ to: ["kid-a"], message: "hi" }))).toBe("Sent #2 to kid-a.");
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("maps delivery to wake and interrupt, and declares interrupt only for a session that starts children", async () => {
		const { run, send, tool } = sender();
		await run({ to: "kid-a", message: "m", delivery: "next" });
		await run({ to: "kid-a", message: "m", delivery: "interrupt" });
		await run({ to: "kid-a", message: "m" });
		expect(send.mock.calls.map(([, , options]) => [options.wake, options.interrupt])).toEqual([
			[false, undefined],
			[undefined, true],
			[undefined, undefined],
		]);
		const delivery = (t: { parameters: any }) => t.parameters.properties.delivery.enum;
		expect(delivery(tool)).toEqual(["next", "wake", "interrupt"]);
		expect(delivery(sender(false).tool)).toEqual(["next", "wake"]);
	});
});
