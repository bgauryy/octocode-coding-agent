import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { tmp } from "./octocode/helpers.ts";

const resolverUrl = pathToFileURL(path.resolve(__dirname, "../scripts/source-resolver.ts")).href;
const child = path.resolve(__dirname, "helpers/pacing-child.ts");
const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Runs one stand-in process; resolves with the times its slots were admitted. */
function run(
	file: string,
	count: number,
	rpm: number,
	learn?: { remaining: number; resetMs: number },
): Promise<number[]> {
	return new Promise((resolve, reject) => {
		const proc = spawn(process.execPath, ["--import", resolverUrl, child], {
			env: {
				...process.env,
				DB_FILE: file,
				COUNT: String(count),
				RPM: String(rpm),
				...(learn ? { LEARN_REMAINING: String(learn.remaining), LEARN_RESET_MS: String(learn.resetMs) } : {}),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		proc.stdout.on("data", (chunk) => (out += chunk));
		proc.stderr.on("data", (chunk) => (err += chunk));
		proc.on("error", reject);
		proc.on("close", (code) =>
			code === 0 ? resolve(JSON.parse(out) as number[]) : reject(new Error(`exit ${code}: ${err}`)),
		);
	});
}

describe("one budget across real processes", () => {
	it("spaces the sends of two processes on one database as one stream", async () => {
		const dir = tmp();
		dirs.push(dir);
		const file = path.join(dir, "pacing.db");
		// 1200 requests per minute: 50 ms apart after a burst of 5.
		const [one, two] = await Promise.all([run(file, 10, 1200), run(file, 10, 1200)]);
		const all = [...one, ...two].sort((a, b) => a - b);
		expect(all).toHaveLength(20);
		const SLACK_MS = 20;
		for (let i = 0; i < all.length; i++) {
			for (let j = i + 6; j < all.length; j++) {
				// Any span holds at most the burst of 5 plus one send per 50 ms.
				expect(all[j] - all[i]).toBeGreaterThanOrEqual((j - i - 5) * 50 - SLACK_MS);
			}
		}
		// Without sharing, two processes would each pace alone and finish in about half this time.
		expect(all[19] - all[0]).toBeGreaterThanOrEqual((20 - 5) * 50 - SLACK_MS);
	});

	it("paces one process by what another learned from the response headers", async () => {
		const dir = tmp();
		dirs.push(dir);
		const file = path.join(dir, "pacing.db");
		// The first process hears 30 requests left for the next 20 s: one send per 667 ms. It sends nothing itself.
		await run(file, 0, 6000, { remaining: 30, resetMs: 20_000 });
		// The second would pace at 10 ms with a burst of 5 on its own.
		const times = await run(file, 3, 6000);
		expect(times[1] - times[0]).toBeGreaterThanOrEqual(600);
		expect(times[2] - times[1]).toBeGreaterThanOrEqual(600);
	});
});
