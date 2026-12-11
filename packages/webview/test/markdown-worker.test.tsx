/** @vitest-environment jsdom */
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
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
