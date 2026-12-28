import { validateToolArguments } from "@octocodeai/octocode-ai";
import { describe, expect, it, vi } from "vitest";
import { createMcpToolDefinition } from "../src/tool-definition.ts";

const define = (inputSchema: Record<string, unknown>, sent: Record<string, unknown>[] = []) =>
	createMcpToolDefinition({
		server: "octocode",
		tool: { name: "localFetch", inputSchema },
		name: "mcp__octocode__localFetch",
		exposure: "direct",
		namespace: "mcp" as never,
		timeoutMs: 1000,
		getClient: async () => ({
			callTool: async (_name, args) => {
				sent.push(args);
				return { content: [{ type: "text", text: "OK" }] };
			},
		}),
	});

const validate = (tool: ReturnType<typeof define>, args: Record<string, unknown>) =>
	validateToolArguments(tool as never, { type: "toolCall", id: "c", name: tool.name, arguments: args as never });

/** The octocode shape: `queries` items declare `reasoning` (not `reason`), `responseChars` and `cursor` sit at the root. */
const ITEM = {
	type: "object",
	properties: { path: { type: "string" }, reasoning: { type: "string" } },
	required: ["path"],
	additionalProperties: false,
};
const OCTOCODE = {
	type: "object",
	properties: {
		queries: { type: "array", maxItems: 5, items: { $ref: "#/$defs/query" } },
		responseChars: { type: "integer" },
		cursor: { type: "string" },
	},
	additionalProperties: false,
	$defs: { query: ITEM },
};

// The server owns its input (by design): nothing is added, moved or converted, and a call its schema rejects fails
// instead of being repaired, except that a list or object sent as a JSON string is parsed. The one field dropped is a top-level string `reason` that a closed schema
// neither declares nor accepts, carried over from native tools.
describe("MCP dispatch", () => {
	it.each(["before lookup", "during lookup"])("stops a cancelled call %s", async (when) => {
		const controller = new AbortController();
		const callTool = vi.fn(async () => ({ content: [] }));
		const getClient = vi.fn(async () => {
			controller.abort(new Error("cancelled"));
			return { callTool };
		});
		const tool = createMcpToolDefinition({
			server: "docs",
			tool: { name: "write", title: "  ", description: " ", inputSchema: { type: "object" } },
			name: "mcp__docs__write",
			exposure: "direct",
			namespace: "mcp" as never,
			timeoutMs: 1000,
			getClient,
		});
		expect(tool.description).toBe("MCP tool write from server docs");
		if (when === "before lookup") controller.abort(new Error("cancelled"));
		await expect(tool.execute("id", {}, controller.signal, undefined, {} as never)).rejects.toThrow("cancelled");
		expect(getClient).toHaveBeenCalledTimes(when === "before lookup" ? 0 : 1);
		expect(callTool).not.toHaveBeenCalled();
	});
});

describe("MCP tool arguments", () => {
	it("prepares only by dropping a leaked top-level reason and opts out of validator coercion", () => {
		const tool = define(OCTOCODE);
		const args = { queries: [{ path: "a", reasoning: "why" }], responseChars: 4000 };
		expect(tool.prepareArguments?.({ ...args, reason: "copied from a native tool" })).toEqual(args);
		expect(tool.prepareArguments?.(args)).toBe(args);
		expect(tool.coerceArguments).toBe(false);
	});

	it("sends valid arguments to the server exactly as the model wrote them", async () => {
		const sent: Record<string, unknown>[] = [];
		const tool = define(OCTOCODE, sent);
		const args = { queries: [{ path: "a", reasoning: "why" }, { path: "b" }], responseChars: 4000 };
		const validated = validate(tool, args);
		expect(validated).toEqual(args);
		await tool.execute("c", validated, undefined, undefined, {} as never);
		expect(sent).toEqual([args]);
	});

	it("refuses invented names on each attempt, identifies sibling fields and forwards only the valid control", async () => {
		const sent: Record<string, unknown>[] = [];
		const tool = define(
			{
				...OCTOCODE,
				$defs: {
					query: {
						...ITEM,
						properties: {
							...ITEM.properties,
							maxDepth: { type: "integer" },
							testCode: { enum: ["include", "exclude"] },
						},
					},
				},
			},
			sent,
		);
		const run = async (args: Record<string, unknown>) =>
			tool.execute("c", validate(tool, args), undefined, undefined, {} as never);
		for (const key of ["maxDepthValue", "testCodeinclude"]) {
			const args = { queries: [{ path: "a", [key]: 3 }] };
			for (let attempt = 0; attempt < 2; attempt++) {
				const refusal = await run(args).then(
					() => {
						throw new Error("expected refusal");
					},
					(error: Error) => error.message,
				);
				expect(refusal).toContain(`queries.0: unexpected property ${key}`);
				expect(refusal).toContain("Declared fields at /queries/0: path, reasoning, maxDepth, testCode.");
				expect(refusal).not.toMatch(/Send this call|split into calls/);
			}
		}
		expect(sent).toEqual([]);
		const valid = { queries: [{ path: "a", maxDepth: 3, testCode: "include" }] };
		await run(valid);
		expect(sent).toEqual([valid]);
	});

	it("identifies a literal trailing colon in a rejected key on the first attempt", () => {
		const tool = define(OCTOCODE);
		const invalid = { queries: [{ "path:": "a" }] };
		expect(() => validate(tool, invalid)).toThrow('Use "path" for the rejected key "path:" at /queries/0.');
		expect(validate(tool, { queries: [{ path: "a" }] })).toEqual({ queries: [{ path: "a" }] });
	});

	it("keeps a reason the server declares", () => {
		const tool = define({ type: "object", properties: { reason: { type: "string" } }, additionalProperties: false });
		expect(validate(tool, { reason: "r" })).toEqual({ reason: "r" });
	});

	it("rejects the shapes it used to rewrite, instead of repairing them", () => {
		const tool = define(OCTOCODE);
		for (const args of [
			{ queries: [{ path: "a" }], reason: "copied from a native tool" },
			{ queries: [{ path: "a", reason: "r" }] },
			{ queries: [{ path: "a", responseChars: 4000 }] },
			{ queries: [{ path: "a" }], responseChars: "4000" },
		]) {
			expect(() => validate(tool, args)).toThrow(/mcp__octocode__localFetch/);
		}
	});

	it("parses a list sent as a JSON string, and only when the result fits the schema", () => {
		const tool = define(OCTOCODE);
		expect(validate(tool, { queries: '[{"path":"a"}]' })).toEqual({ queries: [{ path: "a" }] });
		expect(() => validate(tool, { queries: '[{"path":1}]' })).toThrow(/mcp__octocode__localFetch/);
	});
});

it("reports the selected branch for each array element, including a referenced item union", () => {
	const tool = define({
		...OCTOCODE,
		$defs: {
			query: {
				oneOf: ["file", "tree"].map((op) => ({
					type: "object",
					properties: { op: { const: op }, [op]: { type: "string" } },
					required: ["op"],
					unevaluatedProperties: false,
				})),
			},
		},
	});
	const args = {
		queries: [
			{ op: "file", fileValue: "a" },
			{ op: "tree", treeValue: "b" },
		],
	};
	const failure = () => validate(tool, args);
	expect(failure).toThrow(/queries\.0: unexpected property fileValue/);
	expect(failure).toThrow(/queries\.1: unexpected property treeValue/);
	expect(failure).toThrow(/Declared fields at \/queries\/0: op, file\./);
	expect(failure).toThrow(/Declared fields at \/queries\/1: op, tree\./);
});

it("withholds sibling names from an incomplete union at the validator's error limit", () => {
	const tool = define({
		...OCTOCODE,
		$defs: {
			query: {
				oneOf: ["file", "tree"].map((op) => ({
					type: "object",
					properties: { op: { const: op }, [op]: { type: "string" } },
					required: ["op"],
					additionalProperties: false,
				})),
			},
		},
	});
	const run = () =>
		validate(tool, {
			queries: [
				{ op: "file", a: 1 },
				{ op: "tree", b: 1 },
			],
		});
	expect(run).toThrow(/Declared fields at \/queries\/0: op, file\./);
	expect(run).toThrow(/Load the full schema/);
	expect(run).not.toThrow(/Declared fields at \/queries\/1: op, file\./);
});
