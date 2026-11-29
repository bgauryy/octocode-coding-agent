import { parseArgs } from "node:util";
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

const MAX_TEXT_UNITS = 4096;
const DEADLINE_MS = 1000;
const IDENTITY = { name: "text-measure", version: "0.1.0" };

// Keep shared purpose here; tool-specific triggers and field rules belong beside their declarations.
const INSTRUCTIONS =
	"Measure UTF-8 bytes in text supplied by the caller. No files or external services are accessed. Byte counts are not token counts.";

// Describe meaningful units and limits once. A strict object rejects misspelled or invented fields.
const inputSchema = z
	.object({
		text: z
			.string()
			.max(MAX_TEXT_UNITS)
			.describe("Text to measure, at most 4,096 UTF-16 code units; empty text is accepted."),
	})
	.strict();
const outputSchema = z
	.object({
		utf8Bytes: z
			.number()
			.int()
			.min(0)
			.max(MAX_TEXT_UNITS * 3)
			.describe("UTF-8 byte length of the text."),
	})
	.strict();

/** The SDK validates input before this pure operation; an aborted request starts no work. */
export function measureText(text, signal) {
	signal.throwIfAborted();
	// One O(n) scan, no second encoded buffer or cache. Keep tiny pure work synchronous.
	return { utf8Bytes: Buffer.byteLength(text, "utf8") };
}

export function createServer({ lifetime = new AbortController(), pending = new Set() } = {}) {
	const server = new McpServer(IDENTITY, { instructions: INSTRUCTIONS });
	server.registerTool(
		"measure_text",
		{
			// Lead with the task that should trigger a call, then the evidence returned; avoid generic promises.
			description:
				"Measure supplied text before checking a UTF-8 byte limit. Returns its byte length without reading files or sending the text elsewhere.",
			inputSchema,
			outputSchema,
			// Hints describe actual behavior; changing effects requires enforcement and approval, not just new hints.
			annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		},
		async ({ text }, context) => {
			const signal = AbortSignal.any([context.mcpReq.signal, lifetime.signal, AbortSignal.timeout(DEADLINE_MS)]);
			// Own each operation through settlement. Extensions must pass this signal to their actual I/O.
			const operation = Promise.resolve().then(() => {
				const result = measureText(text, signal);
				// Return only needed evidence. The strict schema bounds this tiny result; never echo submitted text.
				return {
					structuredContent: result,
					content: [{ type: "text", text: `${result.utf8Bytes} UTF-8 bytes` }],
				};
			});
			pending.add(operation);
			try {
				return await operation;
			} finally {
				pending.delete(operation);
			}
		},
	);
	return server;
}

async function main() {
	const { values } = parseArgs({ options: { help: { type: "boolean" } } });
	if (values.help) {
		process.stdout.write(
			"Usage: node server.mjs [--help]\nServes measure_text over stdio; at most 4,096 UTF-16 code units per call.\nRequires the pinned SDK dependencies. No downloads, registration or external access.\n",
		);
		return;
	}
	const lifetime = new AbortController();
	const pending = new Set();
	let closing;
	// The SDK owns protocol framing and both supported handshakes. Bound even escaped JSON before parsing.
	const handle = serveStdio(() => createServer({ lifetime, pending }), {
		transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 32768 }),
		onerror: (error) => {
			process.stderr.write(`text-measure transport: ${error.message}\n`);
			process.exitCode = 1;
			stop();
		},
	});
	function shutdown() {
		return (closing ??= (async () => {
			lifetime.abort();
			try {
				await handle.close();
			} finally {
				await Promise.allSettled(pending);
			}
		})());
	}
	function stop() {
		// Shutdown owns its rejection; logs go to stderr because stdout is reserved for MCP traffic.
		void shutdown().catch((error) => {
			process.stderr.write(`text-measure shutdown: ${error.message}\n`);
			process.exitCode = 1;
		});
	}
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	process.stdin.once("end", stop);
}

// Importing the factory for tests does not open a transport.
if (import.meta.main)
	main().catch((error) => {
		process.stderr.write(`text-measure: ${error.message}\n`);
		process.exitCode = 1;
	});
