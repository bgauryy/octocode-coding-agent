/** @vitest-environment jsdom */
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Markdown } from "../src/app/live/Markdown.tsx";
import {
	type MarkdownWorkerLike,
	MarkdownCancelled,
	OFFLOAD_MIN_CHARS,
	sanitizeMarkdownOffThread,
	setMarkdownWorkerFactory,
	shouldOffloadMarkdown,
} from "../src/markdown.ts";
import { parseMarkdown } from "../src/markdown-parse.ts";

const big = (tail: string) => `${"word ".repeat(OFFLOAD_MIN_CHARS / 5)}\n\n${tail}`;

/** A worker that parses for real but replies only when told, so tests control the order of replies. */
function fakeWorker() {
	const requests: Array<{ id: number; source: string }> = [];
	const worker: MarkdownWorkerLike = {
		onmessage: null,
		onerror: null,
		postMessage: (request) => requests.push(request),
		terminate: () => {},
	};
	const reply = (index: number) =>
		worker.onmessage?.({ data: { id: requests[index].id, parsed: parseMarkdown(requests[index].source) } });
	return { worker, requests, reply };
}

afterEach(() => setMarkdownWorkerFactory(undefined));

describe("Markdown worker offload", () => {
	it("keeps small text and worker-less pages on the page's thread", () => {
		setMarkdownWorkerFactory(() => fakeWorker().worker);
		expect(shouldOffloadMarkdown("small")).toBe(false);
		expect(shouldOffloadMarkdown(big("x"))).toBe(true);
		setMarkdownWorkerFactory(undefined);
		expect(shouldOffloadMarkdown(big("x"))).toBe(false);
		render(<Markdown text={"## Small\n\ntext"} />);
		expect(screen.getByRole("heading", { name: "Small" })).toBeInTheDocument();
	});

	it("renders large text from the worker's parse, sanitized and highlighted on the page", async () => {
		const fake = fakeWorker();
		setMarkdownWorkerFactory(() => fake.worker);
		const { container } = render(
			<Markdown text={big('## Big\n\n```ts\nconst a = 1;\n```\n\n<img src=x onerror="alert(1)">')} />,
		);
		await waitFor(() => expect(fake.requests).toHaveLength(1));
		fake.reply(0);
		expect(await screen.findByRole("heading", { name: "Big" })).toBeInTheDocument();
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("pre code span[class^='hljs-']")).not.toBeNull();
	});

	it("drops a stale render when a newer request for the same view replaced it", async () => {
		const fake = fakeWorker();
		setMarkdownWorkerFactory(() => fake.worker);
		const first = sanitizeMarkdownOffThread("view", big("# old"));
		const second = sanitizeMarkdownOffThread("view", big("# new"));
		await expect(first.result).rejects.toBeInstanceOf(MarkdownCancelled);
		fake.reply(0);
		fake.reply(1);
		const fragment = await second.result;
		expect(fragment.querySelector("h1")?.textContent).toBe("new");
	});

	it("falls back to rendering on the page when the worker fails", async () => {
		const fake = fakeWorker();
		setMarkdownWorkerFactory(() => fake.worker);
		render(<Markdown text={big("## Fallback")} />);
		await waitFor(() => expect(fake.requests).toHaveLength(1));
		fake.worker.onerror?.({});
		expect(await screen.findByRole("heading", { name: "Fallback" })).toBeInTheDocument();
		expect(shouldOffloadMarkdown(big("x"))).toBe(false);
	});
});

it("keeps only the latest large render per view while the worker is busy", async () => {
	const fake = fakeWorker();
	setMarkdownWorkerFactory(() => fake.worker);
	const first = sanitizeMarkdownOffThread("stream", big("start"));
	const other = sanitizeMarkdownOffThread("second", big("separate"));
	const discarded = [first.result.catch((error) => error)];
	for (let i = 1; i < 50; i++)
		discarded.push(sanitizeMarkdownOffThread("stream", big("update " + i)).result.catch((error) => error));
	const last = sanitizeMarkdownOffThread("stream", big("# final"));
	const posted = fake.requests.length;
	for (const reason of await Promise.all(discarded)) expect(reason).toBeInstanceOf(MarkdownCancelled);
	fake.reply(0);

	fake.reply(1);
	expect((await other.result).textContent).toContain("separate");
	fake.reply(fake.requests.length - 1);
	expect((await last.result).querySelector("h1")?.textContent).toBe("final");
	expect(posted).toBe(1);
	expect(fake.requests).toHaveLength(3);
	expect(fake.requests[1].source).toContain("separate");
});

it("shows incoming text immediately and drops a previous answer while the worker parses its replacement", async () => {
	const fake = fakeWorker();
	setMarkdownWorkerFactory(() => fake.worker);
	const initial = big("## Original");
	const view = render(<Markdown text={initial} />);
	fake.reply(0);
	expect(await screen.findByRole("heading", { name: "Original" })).toBeInTheDocument();
	view.rerender(<Markdown text={initial + "\n\nnew chunk"} />);
	expect(view.container.querySelector(".markdown-body")?.textContent).toContain("new chunk");
	expect(screen.getByRole("heading", { name: "Original" })).toBeInTheDocument();
	view.rerender(<Markdown text={big("## Replacement")} />);
	expect(view.container.querySelector(".markdown-body")?.textContent).not.toContain("Original");
	expect(view.container.querySelector(".markdown-body")?.textContent).toContain("Replacement");
	fake.reply(1);
	fake.reply(2);
	expect(await screen.findByRole("heading", { name: "Replacement" })).toBeInTheDocument();
});

it("keeps a cancelled queued view out of the parser and lets the active view finish", async () => {
	const fake = fakeWorker();
	setMarkdownWorkerFactory(() => fake.worker);
	const active = sanitizeMarkdownOffThread("active", big("first"));
	const queued = sanitizeMarkdownOffThread("other", big("cancelled"));
	queued.cancel();
	await expect(queued.result).rejects.toBeInstanceOf(MarkdownCancelled);
	fake.reply(0);
	expect((await active.result).textContent).toContain("first");
	expect(fake.requests).toHaveLength(1);
});

it("falls back without leaking requests when dispatch throws", async () => {
	const fake = fakeWorker();
	fake.worker.postMessage = () => {
		throw new Error("dispatch failed");
	};
	setMarkdownWorkerFactory(() => fake.worker);
	render(<Markdown text={big("## Local")} />);
	expect(await screen.findByRole("heading", { name: "Local" })).toBeInTheDocument();
	expect(shouldOffloadMarkdown(big("test"))).toBe(false);
});

it("shares identical active work between two readers without sharing live DOM nodes", async () => {
	const fake = fakeWorker();
	setMarkdownWorkerFactory(() => fake.worker);
	const a = sanitizeMarkdownOffThread("left", big("## shared"));
	const b = sanitizeMarkdownOffThread("right", big("## shared"));
	fake.reply(0);
	expect(fake.requests).toHaveLength(1);
	const [first, second] = await Promise.all([a.result, b.result]);
	first.querySelector("h2")!.remove();
	expect(second.querySelector("h2")?.textContent).toBe("shared");
});
it("releases queued work after a silent parser failure and clears its deadline", async () => {
	vi.useFakeTimers();
	try {
		const fake = fakeWorker();
		const end = vi.spyOn(fake.worker, "terminate");
		setMarkdownWorkerFactory(() => fake.worker);
		const a = sanitizeMarkdownOffThread("left", big("## held"));
		const b = sanitizeMarkdownOffThread("right", big("## other"));
		const results = Promise.allSettled([a.result, b.result]);
		await vi.advanceTimersByTimeAsync(30_000);
		expect(end).toHaveBeenCalledOnce();
		expect((await results).map((r) => r.status)).toEqual(["rejected", "rejected"]);
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});
it("drops stopped code and table streams while another view settles and a new answer starts", async () => {
	const fake = fakeWorker();
	setMarkdownWorkerFactory(() => fake.worker);
	const first = big("## Old");
	const table = big("## Other\n\n|item|\n|---|\n|verified|");
	const view = render(
		<>
			<Markdown text={first} />
			<Markdown text={table} />
		</>,
	);
	for (let i = 0; i < 50; i++)
		view.rerender(
			<>
				<Markdown text={first + " " + i} />
				<Markdown text={table} />
			</>,
		);
	view.rerender(
		<>
			<Markdown text="Stopped" />
			<Markdown text={table} />
		</>,
	);
	fake.reply(0);
	expect(fake.requests[1].source).toBe(table);
	fake.reply(1);
	expect(await screen.findByRole("cell", { name: "verified" })).toBeInTheDocument();
	const next = big("## Fresh\n\n```ts\nconst ok = true;\n```");
	view.rerender(
		<>
			<Markdown text={next} />
			<Markdown text={table} />
		</>,
	);
	fake.reply(2);
	expect(await screen.findByRole("heading", { name: "Fresh" })).toBeInTheDocument();
	expect(view.container.querySelector("pre code")).toHaveTextContent("const ok = true");
	expect(view.container.textContent).not.toContain("Old");
	expect(fake.requests).toHaveLength(3);
});
