import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fault, snapshotSkill } from "./files.mjs";

/** No shell, environment credentials, target script execution, or unbounded child output. */
export function runChecker(checker, target, temporary, signal) {
	signal.throwIfAborted();
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			[
				"--permission",
				`--allow-fs-read=${temporary}`,
				`--allow-fs-read=${path.dirname(checker)}`,
				checker,
				target,
				"--json",
				"--sizes",
				"--tells",
			],
			{ cwd: temporary, env: { HOME: temporary, TMPDIR: temporary, LANG: "C" }, stdio: ["ignore", "pipe", "pipe"] },
		);
		const output = [];
		let size = 0;
		let failure;
		let escalation;
		const stop = (error) => {
			if (failure) return;
			failure = error;
			child.kill("SIGTERM");
			escalation = setTimeout(() => child.kill("SIGKILL"), 250);
			escalation.unref();
		};
		const aborted = () =>
			stop(
				fault(
					signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled",
					"The audit was cancelled or timed out.",
				),
			);
		signal.addEventListener("abort", aborted, { once: true });
		if (signal.aborted) aborted();
		child.stdout.on("data", (chunk) => {
			size += chunk.length;
			if (size > 262144) stop(fault("output_limit", "The checker exceeded its output limit."));
			else output.push(chunk);
		});
		child.stderr.on("data", (chunk) => {
			size += chunk.length;
			if (size > 262144) stop(fault("output_limit", "The checker exceeded its output limit."));
		});
		child.on("error", (error) => {
			failure ??= error;
		});
		child.on("close", (code) => {
			clearTimeout(escalation);
			signal.removeEventListener("abort", aborted);
			if (failure) return reject(failure);
			if (code !== 0 && code !== 1)
				return reject(
					fault("checker_failed", "The checker did not complete. Verify its installed version and prerequisites."),
				);
			try {
				const result = JSON.parse(Buffer.concat(output).toString("utf8"));
				if (
					!Array.isArray(result.results) ||
					result.results.length !== 1 ||
					!Array.isArray(result.results[0]?.findings)
				)
					throw new Error("shape");
				resolve(result);
			} catch {
				reject(fault("checker_failed", "The checker returned an unexpected result."));
			}
		});
	});
}

export async function reviewSkill(root, input, checker, signal) {
	const temporary = await realpath(await mkdtemp(path.join(os.tmpdir(), "harness-audit-")));
	try {
		const snapshot = await snapshotSkill(root, input, temporary, signal);
		const result = await runChecker(checker, snapshot.output, temporary, signal);
		const item = result.results[0];
		return {
			status: result.errorCount || result.warnCount ? "findings" : "pass",
			target: input,
			errorCount: result.errorCount,
			warnCount: result.warnCount,
			findings: item.findings.slice(0, 40).map((entry) => ({
				severity: entry.level === "ERROR" ? "error" : "warning",
				code: entry.code,
				message: entry.message.replaceAll(temporary, "<snapshot>").slice(0, 1000),
				...(entry.file ? { file: entry.file } : {}),
				...(entry.line ? { line: entry.line } : {}),
			})),
			truncated: item.findings.length > 40,
			sizes: item.sizes ?? null,
			snapshot: { files: snapshot.files, bytes: snapshot.bytes },
			limitations: [
				"Standalone structural review; sibling-skill availability is not checked.",
				"No target scripts, activation trials or security approval were performed.",
			],
		};
	} finally {
		await rm(temporary, { recursive: true, force: true });
	}
}
