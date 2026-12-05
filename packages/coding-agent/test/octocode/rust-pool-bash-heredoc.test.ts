import fs from "node:fs";
import path from "node:path";
import type { TranscriptContext } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { RustPoolExecutor } from "../../src/octocode/subagents/pool/rust-pool.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { setCurrentSession } from "../../src/storage/runtime-paths.ts";
import { baseEnv, prepareChild } from "./agent-context/capture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { childRunOf, fauxModel, hostParentOf } from "./run-host/harness.ts";
import { callThenSay, hostRuns, turns } from "./run-host/pool-harness.ts";

const closers: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

/**
 * A pooled child's `bash` call running a Python here-document that edits a doc comment (`'/**`) while a teammate holds a
 * reservation. The reservation gate once expanded `/**` in the body from the file system root, so the call sat before it
 * ran for minutes with no process and no result. It must come back with Python's output and exit code.
 */
const pythonEdit = (dir: string) =>
	[
		`cd ${dir}; python3 - <<'EOF'`,
		"s='''/**",
		" * The doc.",
		" */'''",
		"print('heredoc-ran', len(s), [x * 2 for x in range(3)], '?' * 3)",
		"EOF",
	].join("\n");

const resultText = (context: TranscriptContext): string | undefined => {
	const result = context.messages.findLast((message) => message.role === "toolResult");
	return result ? JSON.stringify(result.content) : undefined;
};

/** Runs one `bash` call in a pooled child while a teammate holds `held.ts`; the tool result the model saw and the run's time. */
async function pooledBashUnderLock(command: (dir: string) => string) {
	const prepared = await prepareChild("implementer", "implementer");
	closers.push(() => prepared.cleanup());
	const env = baseEnv(prepared.fx);
	const holder = new Team(fakeHost().api, env);
	await holder.start(fakeCtx({ cwd: prepared.fx.cwd }));
	holder.join();
	closers.push(() => holder.stop());
	const held = path.join(prepared.runIn.cwd, "held.ts");
	fs.writeFileSync(held, "kept\n");
	expect(holder.lock([held], "work")).toMatchObject({ ok: true });

	const { faux, feature } = fauxModel();
	const pool = new RustPoolExecutor({ runHostParent: () => ({ ...hostParentOf(prepared, feature), env }) });
	closers.push(() => pool.close());
	let seen: string | undefined;
	const input = { command: command(prepared.runIn.cwd), reason: "run it" };
	faux.setResponses(
		turns(
			callThenSay([{ name: "bash", input }], "ran", [], (context) => {
				seen = resultText(context) ?? seen;
			}),
		),
	);
	setCurrentSession("parent-session-example", prepared.fx.cwd);
	const started = performance.now();
	const outcome = await pool.execute(childRunOf(prepared));
	return { outcome, seen, ms: performance.now() - started, held };
}

describe.runIf(hostRuns)("a pooled child's bash call while a teammate holds a file", () => {
	it("refuses a write to the held file, so the gate is live on this path", async () => {
		const { seen, held } = await pooledBashUnderLock((dir) => `cd ${dir}; echo x > held.ts`);
		expect(seen).toContain("reserved");
		expect(fs.readFileSync(held, "utf8")).toBe("kept\n");
	});

	it("runs a python heredoc with a doc comment and returns its output and exit code within seconds", async () => {
		const { outcome, seen, ms } = await pooledBashUnderLock(pythonEdit);
		expect(outcome.error).toBeUndefined();
		expect(seen).toContain("heredoc-ran");
		expect(seen).toMatch(/exit 0/);
		expect(ms).toBeLessThan(30_000);
	});
});
