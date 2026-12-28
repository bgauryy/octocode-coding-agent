import fs from "node:fs";
import { expect, it } from "vitest";
import { records, settledRuns } from "./e2e-a2a-helpers.ts";
import {
	type Run,
	killEverything,
	sandbox,
	script,
	startEndpoint,
	until,
	writeSettings,
} from "./e2e-real-process-harness.ts";

async function rpc(run: Run, type: string, fields: Record<string, unknown> = {}) {
	const id = crypto.randomUUID();
	run.process.stdin!.write(JSON.stringify({ type, id, ...fields }) + "\n");
	const reply = () => records(run).find((r) => r.id === id && r.type === "response");
	await until(
		() => !!reply() || run.process.exitCode !== null || run.process.signalCode !== null,
		type,
		45000,
		run.stderr,
	);
	if (!reply()) throw new Error(run.stderr());
	const result = reply();
	expect(result).toMatchObject({ success: true });
	return result?.data;
}

async function kill(run: Run) {
	run.process.kill("SIGKILL");
	expect((await run.exited).signal).toBe("SIGKILL");
}

it.each([
	{ stage: "ordinary turn", compact: false, abort: false },
	{ stage: "compaction", compact: true, abort: false },
	{ stage: "ordinary turn", compact: false, abort: true },
	{ stage: "compaction", compact: true, abort: true },
])(
	"delivers pending input once and withdrawn input zero times after crashing during $stage (abort=$abort)",
	async ({ compact, abort }) => {
		const endpoint = await startEndpoint({ holdSummary: true });
		const box = sandbox(endpoint);
		try {
			writeSettings(box, { limits: { compaction: { keepRecent: 900 } } });
			const start = (file?: string) =>
				box.start(["--mode", "rpc", ...(file ? ["--session", file] : [])], { stdin: "pipe" });
			const first = start();
			if (compact) {
				for (let i = 1; i <= 2; i++) {
					await rpc(first, "prompt", { message: script([{ text: "history ".repeat(3800) }]) });
					await until(() => settledRuns(first) === i, "seed turn", 30000, first.stderr);
				}
				first.process.stdin!.write('{"type":"compact","id":"compact"}\n');
				await until(() => endpoint.requests.length === 3, "summary request", 30000, first.stderr);
				expect(records(first).some((r) => r.type === "compaction_start")).toBe(true);
			} else {
				await rpc(first, "prompt", { message: script([{ hang: true }]) });
				await until(() => endpoint.requests.length === 1, "busy request", 30000, first.stderr);
			}
			const message = "Queued Q9 " + script([compact ? { text: "received" } : { hang: true }]);
			expect(await rpc(first, "prompt", { message, ...(compact ? {} : { streamingBehavior: "steer" }) })).toMatchObject(
				{ disposition: "queued" },
			);
			expect((await rpc(first, "get_queue")).items).toMatchObject([
				{ mode: compact ? "followUp" : "steer", source: "rpc", text: message },
			]);
			if (abort)
				expect(await rpc(first, "abort")).toEqual({
					steering: compact ? [] : [message],
					followUp: compact ? [message] : [],
				});
			const file = (await rpc(first, "get_state")).sessionFile;
			expect(file).toBeTypeOf("string");
			await kill(first);
			const count = () =>
				fs
					.readFileSync(file, "utf8")
					.split("\n")
					.filter((line) => line.includes("Queued Q9") && JSON.parse(line).message?.role === "user").length;
			expect(count()).toBe(0);
			const before = endpoint.requests.length;
			const resumed = start(file);
			await rpc(resumed, "get_state");
			if (!abort) {
				await until(
					() => (compact ? settledRuns(resumed) > 0 : endpoint.requests.length > before && count() === 1),
					"recovered turn",
					30000,
					resumed.stderr,
				);
				expect(endpoint.requests.slice(before)).toHaveLength(1);
				expect(
					endpoint.requests.at(-1)!.messages.filter((m) => m.role === "user" && m.text.includes("Queued Q9")),
				).toHaveLength(1);
				expect(count()).toBe(1);
			}
			expect((await rpc(resumed, "get_queue")).items).toEqual([]);
			await kill(resumed);
			const again = start(file);
			await rpc(again, "get_state");
			expect(await rpc(again, "prompt", { message: script([{ text: "checked" }]) })).toMatchObject({
				disposition: "started",
			});
			await until(() => settledRuns(again) > 0, "fresh turn", 30000, again.stderr);
			expect(endpoint.requests.length - before).toBe(abort ? 1 : 2);
			expect(count()).toBe(abort ? 0 : 1);
			expect(
				endpoint.requests.at(-1)!.messages.filter((m) => m.role === "user" && m.text.includes("Queued Q9")),
			).toHaveLength(abort ? 0 : 1);
			await kill(again);
		} finally {
			await killEverything();
			await endpoint.close();
			fs.rmSync(box.root, { recursive: true, force: true, maxRetries: 5 });
		}
	},
	120000,
);

it("finishes recovery before a fresh print-mode prompt on the same session", async () => {
	const endpoint = await startEndpoint();
	const box = sandbox(endpoint);
	try {
		const first = box.start(["--mode", "rpc"], { stdin: "pipe" });
		await rpc(first, "prompt", { message: script([{ hang: true }]) });
		await until(() => endpoint.requests.length === 1, "busy request", 30000, first.stderr);
		const message = "recover first " + script([{ text: "recovered" }]);
		expect(await rpc(first, "prompt", { message, streamingBehavior: "followUp" })).toMatchObject({
			disposition: "queued",
		});
		const file = (await rpc(first, "get_state")).sessionFile;
		expect(file).toBeTypeOf("string");
		await kill(first);
		const fresh = "now print " + script([{ text: "finished" }]);
		const print = box.start(["--session", file, "-p", fresh]);
		expect((await print.exited).code, print.stderr()).toBe(0);
		// System updates can follow the user input under the same role. Check both prompts in each request.
		const prompts = endpoint.requests
			.slice(1)
			.map(({ messages }) =>
				messages
					.filter((m) => m.role === "user")
					.flatMap(({ text }) => [message, fresh].filter((prompt) => text.includes(prompt))),
			);
		expect(prompts).toEqual([[message], [message, fresh]]);
	} finally {
		await killEverything();
		await endpoint.close();
		fs.rmSync(box.root, { recursive: true, force: true, maxRetries: 5 });
	}
}, 120000);
