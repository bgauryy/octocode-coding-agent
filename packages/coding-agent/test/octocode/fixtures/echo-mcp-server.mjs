// A minimal stdio MCP server: one read-only tool, `shout`, that returns its text upper-cased.
import fs from "node:fs";
import readline from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const log = process.env.ECHO_MCP_LOG;

readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.method === "initialize") {
		send({
			id: message.id,
			result: {
				protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "echo", version: "1.0.0" },
			},
		});
	} else if (message.method === "tools/list") {
		send({
			id: message.id,
			result: {
				tools: [
					{
						name: "shout",
						description: "Upper-cases the text it is given.",
						inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
						annotations: { readOnlyHint: true },
					},
				],
			},
		});
	} else if (message.method === "tools/call") {
		const text = String(message.params?.arguments?.text ?? "");
		if (log) fs.appendFileSync(log, `${text}\n`);
		send({ id: message.id, result: { content: [{ type: "text", text: text.toUpperCase() }] } });
	} else if (message.id !== undefined) {
		send({ id: message.id, error: { code: -32601, message: "method not found" } });
	}
});
