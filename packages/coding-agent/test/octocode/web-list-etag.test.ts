import fs from "node:fs";
import http from "node:http";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { DOCS_ROUTES } from "@octocodeai/octocode-contracts/docs";
import { WORKSPACE_ROUTES } from "@octocodeai/octocode-contracts/protocol";
import { AGENT_DIR } from "../../src/storage/agent-layout.ts";
import { handleDocsRequest, repoDocsNeverTrusted } from "../../src/octocode/workspace/docs.ts";
import { handleReportsRequest } from "../../src/octocode/workspace/reports.ts";
import { replier } from "../../src/octocode/web-daemon/http-util.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const close of cleanup.reverse()) close();
	cleanup.length = 0;
});

interface Answer {
	status: number;
	body: unknown;
	etag: string | undefined;
}

function workspace(): { root: string; write: (relative: string, text: string) => string } {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-list-etag-"));
	cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
	const write = (relative: string, text: string) => {
		const file = path.join(root, AGENT_DIR, relative);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, text);
		return file;
	};
	return { root, write };
}

function get(etag?: string): IncomingMessage {
	return { method: "GET", headers: etag ? { "if-none-match": etag } : {} } as unknown as IncomingMessage;
}

/** Moves a file's modification time forward, as a later save would, without waiting on the clock. */
function touch(file: string, seconds: number): void {
	const later = new Date(Date.now() + seconds * 1000);
	fs.utimesSync(file, later, later);
}

async function docs(root: string, etag?: string, search = ""): Promise<Answer> {
	let answer: Answer | undefined;
	const url = new URL(`http://127.0.0.1${DOCS_ROUTES.index}${search}`);
	await handleDocsRequest(
		get(etag),
		url,
		root,
		(status, body, headers) => (answer = { status, body, etag: headers?.etag }),
		repoDocsNeverTrusted,
	);
	return answer!;
}

function reports(root: string, etag?: string): Answer {
	let answer: Answer | undefined;
	handleReportsRequest(
		get(etag),
		new URL(`http://127.0.0.1${WORKSPACE_ROUTES.reports}`),
		root,
		(status, body, headers) => (answer = { status, body, etag: headers?.etag }),
	);
	return answer!;
}

it("answers the Docs list with a weak ETag, 304 while unchanged and 200 after an edit, a new file or a removal", async () => {
	const { root, write } = workspace();
	const file = write("plans/step.md", "# Step\n");
	const first = await docs(root);
	expect(first.status).toBe(200);
	expect(first.etag).toMatch(/^W\/".+"$/);

	const unchanged = await docs(root, first.etag);
	expect(unchanged).toEqual({ status: 304, body: undefined, etag: first.etag });

	touch(file, 5);
	const edited = await docs(root, first.etag);
	expect(edited.status).toBe(200);
	expect(edited.etag).not.toBe(first.etag);

	write("plans/next.md", "# Next\n");
	const added = await docs(root, edited.etag);
	expect(added.status).toBe(200);
	expect((added.body as { docs: unknown[] }).docs).toHaveLength(2);

	fs.rmSync(file);
	const removed = await docs(root, added.etag);
	expect(removed.status).toBe(200);
	expect((removed.body as { docs: unknown[] }).docs).toHaveLength(1);
	expect((await docs(root, removed.etag)).status).toBe(304);
});

it("tags the Docs list with scratch opted in apart from the list without it", async () => {
	const { root, write } = workspace();
	write("plans/step.md", "# Step\n");
	const plain = await docs(root);
	const withTmp = await docs(root, plain.etag, "?tmp=1");
	expect(withTmp.status).toBe(200);
	expect(withTmp.etag).not.toBe(plain.etag);
});

it("answers the report list with 304 while unchanged and 200 after a change", () => {
	const { root, write } = workspace();
	const file = write("octocode-research/demo/brief.md", "# Brief\n");
	const first = reports(root);
	expect(first.status).toBe(200);
	expect(first.etag).toMatch(/^W\/".+"$/);
	expect(reports(root, first.etag)).toEqual({ status: 304, body: undefined, etag: first.etag });

	touch(file, 5);
	const edited = reports(root, first.etag);
	expect(edited.status).toBe(200);

	write("octocode-research/other/brief.md", "# Other\n");
	const added = reports(root, edited.etag);
	expect(added.status).toBe(200);
	expect((added.body as { reports: unknown[] }).reports).toHaveLength(2);
	expect(reports(root, added.etag).status).toBe(304);
});

it("sends a 304 with its ETag and no body", async () => {
	const server = http.createServer((_req, res) => replier(res)(304, { ignored: true }, { etag: 'W/"1"' }));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanup.push(() => server.close());
	const { port } = server.address() as { port: number };
	const response = await fetch(`http://127.0.0.1:${port}/`);
	expect(response.status).toBe(304);
	expect(response.headers.get("etag")).toBe('W/"1"');
	expect(await response.text()).toBe("");
});
