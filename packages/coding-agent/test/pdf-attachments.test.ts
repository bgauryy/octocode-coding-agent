import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, DocumentContent, Model } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { processFileArguments } from "../src/cli/file-processor.ts";
import { splitUserContent } from "../src/core/agent-session/queued-start.ts";
import { createHarness, type Harness } from "./test-harness.ts";

const baseModel = (): Model<Api> => ({
	id: "pdf-test",
	name: "PDF Test",
	api: "anthropic-messages",
	provider: "faux",
	baseUrl: "http://localhost:0",
	reasoning: false,
	input: ["text", "image"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 16384,
});

const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n%%EOF\n");
const PDF_BASE64 = PDF_BYTES.toString("base64");

let harness: Harness | undefined;
let dir: string | undefined;
afterEach(() => {
	harness?.cleanup();
	harness = undefined;
	if (dir) rmSync(dir, { recursive: true, force: true });
	dir = undefined;
});

function tempPdf(name = "spec.pdf", bytes: Buffer = PDF_BYTES): string {
	dir = mkdtempSync(join(tmpdir(), "pdf-attach-"));
	const path = join(dir, name);
	writeFileSync(path, bytes);
	return path;
}

function documentsSent(h: Harness): DocumentContent[] {
	return h.faux.contexts
		.flatMap((context) => context.messages)
		.flatMap((message) => (message.role === "user" && Array.isArray(message.content) ? message.content : []))
		.filter((part): part is DocumentContent => part.type === "document");
}

describe("PDF attachments", () => {
	it("an @file PDF argument becomes a document, not text", async () => {
		const path = tempPdf();
		const { text, images } = await processFileArguments([path]);
		expect(images).toEqual([{ type: "document", mimeType: "application/pdf", name: "spec.pdf", data: PDF_BASE64 }]);
		expect(text).toContain(`<file name="${path}">`);
		expect(text).not.toContain("%PDF");
	});

	it("a file named .pdf without PDF bytes stays text", async () => {
		const path = tempPdf("notes.pdf", Buffer.from("just words\n"));
		const { text, images } = await processFileArguments([path]);
		expect(images).toEqual([]);
		expect(text).toContain("just words");
	});

	it("a PDF path typed in the prompt reaches the provider as a document", async () => {
		harness = await createHarness({ model: baseModel() });
		const path = join(harness.tempDir, "spec.pdf");
		writeFileSync(path, PDF_BYTES);
		await harness.session.prompt(`Summarize ${path}`, { attachImagePaths: true });
		expect(documentsSent(harness)).toEqual([
			{ type: "document", mimeType: "application/pdf", name: "spec.pdf", data: PDF_BASE64 },
		]);
	});

	it("an @-mentioned PDF in the prompt, absolute or relative to the project, reaches the provider as a document", async () => {
		harness = await createHarness({ model: baseModel() });
		writeFileSync(join(harness.tempDir, "spec.pdf"), PDF_BYTES);
		await harness.session.prompt(`@spec.pdf and @${join(harness.tempDir, "spec.pdf")} what is in it?`, {
			attachImagePaths: true,
		});
		expect(documentsSent(harness)).toEqual([
			{ type: "document", mimeType: "application/pdf", name: "spec.pdf", data: PDF_BASE64 },
		]);
	});

	it("an @mention that is not a file stays plain text", async () => {
		harness = await createHarness({ model: baseModel() });
		await harness.session.prompt("@alice please review", { attachImagePaths: true });
		expect(documentsSent(harness)).toEqual([]);
	});

	it("a model without document support refuses an attached PDF with a clear message", async () => {
		harness = await createHarness({ model: { ...baseModel(), input: ["text"] } });
		const document: DocumentContent = { type: "document", mimeType: "application/pdf", data: PDF_BASE64 };
		await expect(harness.session.prompt("Summarize", { images: [document] })).rejects.toThrow(
			/does not accept documents/,
		);
		expect(harness.faux.callCount).toBe(0);
	});

	it("queued input keeps its documents when it starts", () => {
		const document: DocumentContent = { type: "document", mimeType: "application/pdf", data: PDF_BASE64 };
		expect(splitUserContent([{ type: "text", text: "see" }, document]).images).toEqual([document]);
	});
});
