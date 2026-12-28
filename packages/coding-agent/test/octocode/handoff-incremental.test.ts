import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import { ReportQueue } from "../../src/octocode/subagents/handoff.ts";
import { AGENT_RESULT_TYPE } from "../../src/octocode/shared/messages.ts";
import { type Report, savePendingReport, takePendingReports } from "../../src/octocode/subagents/handoff/pending.ts";
import { fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const entry = (id: string, customType: string, details: unknown = {}): SessionEntry => ({
	type: "custom_message",
	id,
	parentId: null,
	timestamp: new Date().toISOString(),
	customType,
	content: "",
	display: false,
	details,
});

describe("incremental report receipts", () => {
	it("checks only new entries across ticks in a 10,000-entry in-memory session", () => {
		let visits = 0;
		const entries = Array.from({ length: 10_000 }, (_, index) => ({
			...entry(`e${index}`, "unrelated"),
			get customType() {
				visits++;
				return "unrelated";
			},
		}));
		const queue = new ReportQueue(fakeHost().api);
		const getEntries = vi.fn(() => entries);
		queue.start({ getSessionFile: () => undefined, getEntries, getEntryCount: () => entries.length });
		queue.pendingDir = tmp();
		const report: Report = {
			reportId: "r1",
			content: "report",
			details: { id: "child", status: "done", summary: "Done" },
			wake: true,
		};
		try {
			queue.add(report);
			const initial = visits;
			for (let index = 0; index < 20; index++) queue.recorded();
			expect(visits).toBe(initial);
			expect(getEntries).toHaveBeenCalledTimes(1);
			entries.push(entry("receipt", AGENT_RESULT_TYPE, { reportId: "r1" }) as (typeof entries)[number]);
			queue.recorded();
			expect(visits).toBe(initial);
			expect(getEntries).toHaveBeenCalledTimes(2);
			expect(fs.readdirSync(queue.pendingDir)).toEqual([]);
			// Replacing the tail invalidates the high-water mark.
			entries.splice(
				0,
				entries.length,
				entry("replacement", AGENT_RESULT_TYPE, { reportId: "r2" }) as (typeof entries)[number],
			);
			queue.add({ ...report, reportId: "r2" });
			queue.recorded();
			expect(fs.readdirSync(queue.pendingDir)).toEqual([]);
		} finally {
			queue.persist();
		}
	});

	it("settles a rejected send with a memory receipt before the transcript flushes", async () => {
		vi.useFakeTimers();
		const fake = fakeHost();
		const send = vi.fn(() => Promise.reject(new Error("response lost")));
		fake.api.session.sendMessage = send;
		const entries: SessionEntry[] = [];
		const file = path.join(tmp(), "session.jsonl");
		fs.writeFileSync(file, "");
		const queue = new ReportQueue(fake.api);
		queue.start({ getSessionFile: () => file, getEntries: () => entries });
		queue.pendingDir = tmp();
		try {
			queue.add({
				reportId: "r1",
				content: "report",
				details: { id: "child", status: "done", summary: "Done" },
				wake: true,
			});
			queue.flush();
			entries.push(entry("receipt", AGENT_RESULT_TYPE, { reportId: "r1" }));
			await vi.advanceTimersByTimeAsync(5_000);
			expect(send).toHaveBeenCalledTimes(1);
			expect(fs.readdirSync(queue.pendingDir)).toEqual([]);
		} finally {
			queue.persist();
			vi.useRealTimers();
		}
	});

	it("neither re-queues nor re-sends a delivered report whose send is rejected, even when it is added again", async () => {
		vi.useFakeTimers();
		const fake = fakeHost();
		const send = vi.fn(() => Promise.reject(new Error("accepted, then rejected")));
		fake.api.session.sendMessage = send;
		const entries: SessionEntry[] = [];
		const queue = new ReportQueue(fake.api);
		queue.start({ getSessionFile: () => undefined, getEntries: () => entries });
		queue.pendingDir = tmp();
		const report: Report = {
			reportId: "r1",
			content: "report",
			details: { id: "child", status: "done", summary: "Done" },
			wake: true,
		};
		try {
			queue.add(report);
			entries.push(entry("receipt", AGENT_RESULT_TYPE, { reportId: "r1" }));
			queue.flush();
			await vi.advanceTimersByTimeAsync(60_000);
			queue.add({ ...report });
			queue.retryExhausted();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(send).toHaveBeenCalledTimes(1);
			expect(queue.pendingIds().size).toBe(0);
			expect(fs.readdirSync(queue.pendingDir)).toEqual([]);
		} finally {
			queue.persist();
			vi.useRealTimers();
		}
	});

	it("skips a malformed transcript line that mentions a receipt and still reads the receipt after it", async () => {
		vi.useFakeTimers();
		const fake = fakeHost();
		fake.api.session.sendMessage = vi.fn(() => Promise.reject(new Error("response lost")));
		const file = path.join(tmp(), "session.jsonl");
		fs.writeFileSync(file, `{"customType":"${AGENT_RESULT_TYPE}",\n`);
		const queue = new ReportQueue(fake.api);
		queue.start({ getSessionFile: () => file, getEntries: () => [] });
		queue.pendingDir = tmp();
		try {
			queue.add({
				reportId: "r1",
				content: "report",
				details: { id: "child", status: "done", summary: "Done" },
				wake: true,
			});
			queue.flush();
			await vi.advanceTimersByTimeAsync(5_000);
			expect(fs.readdirSync(queue.pendingDir)).not.toEqual([]);
			fs.appendFileSync(file, `${JSON.stringify(entry("receipt", AGENT_RESULT_TYPE, { reportId: "r1" }))}\n`);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(fs.readdirSync(queue.pendingDir)).toEqual([]);
		} finally {
			queue.persist();
			vi.useRealTimers();
		}
	});
});

describe("pending reports after a requested stop", () => {
	const stop = { id: "child", runId: "run-1", status: "stopped", requested: true, reportId: "stop" };
	const success = (reportId: string, id = "child", runId = "run-1"): Report => ({
		reportId,
		content: reportId,
		details: { id, runId, status: "done", summary: "Done" },
		wake: true,
	});
	it.each(["single", "wave"])(
		"excludes a stopped run from the queue even when the stop is in a %s receipt",
		async (kind) => {
			const dir = tmp();
			const fake = fakeHost();
			const queue = new ReportQueue(fake.api);
			const details =
				kind === "single" ? stop : { reportId: "other", waveReports: [{ reportId: "stop", details: stop }] };
			const file = path.join(tmp(), "session.jsonl");
			fs.writeFileSync(file, JSON.stringify(entry("e1", AGENT_RESULT_TYPE, details)) + "\n");
			queue.start({ getSessionFile: () => file, getEntries: () => [] }, () => false);
			try {
				const conflict = success("late");
				const original = savePendingReport(dir, "child", conflict)!;
				const bytes = fs.readFileSync(original);
				for (const report of await takePendingReports(dir)) queue.add(report);
				expect(queue.pendingIds().size).toBe(0);
				queue.flush();
				queue.stepEnded();
				expect(fake.sent).toEqual([]);
				expect(fs.readFileSync(original + ".stale")).toEqual(bytes);
				expect(await takePendingReports(dir)).toEqual([]);
			} finally {
				queue.persist();
			}
		},
	);
	it("scopes a stop to one parent, worker and run and leaves unrequested stops and legacy reports alone", async () => {
		const dir = tmp();
		const entries = [
			entry("e1", AGENT_RESULT_TYPE, stop),
			entry("e2", AGENT_RESULT_TYPE, { ...stop, id: "crashed", requested: false }),
			entry("e3", AGENT_RESULT_TYPE, { ...stop, id: "old", runId: undefined }),
		];
		const legacy = success("legacy");
		delete legacy.details.runId;
		const valid = [
			success("resumed", "child", "run-2"),
			success("sibling", "other"),
			success("crash", "crashed"),
			success("old", "old"),
			legacy,
		];
		for (const report of valid) savePendingReport(dir, report.details.id, report);
		const host = fakeHost();
		const scoped = new ReportQueue(host.api);
		scoped.start({ getSessionFile: () => undefined, getEntries: () => entries });
		try {
			for (const report of await takePendingReports(dir)) scoped.add(report);
			scoped.flush();
			expect(host.sent.map(({ message }) => message.details.reportId)).toEqual(
				expect.arrayContaining(valid.map((r) => r.reportId)),
			);
			expect(host.sent).toHaveLength(valid.length);
			scoped.start({ getSessionFile: () => undefined, getEntries: () => [] });
			const another = tmp();
			savePendingReport(another, "child", success("other-parent"));
			for (const report of await takePendingReports(another)) scoped.add(report);
			scoped.flush();
			expect(host.sent).toHaveLength(valid.length + 1);
			expect(host.sent.at(-1)?.message.details.reportId).toBe("other-parent");
		} finally {
			scoped.persist();
		}
	});
});
