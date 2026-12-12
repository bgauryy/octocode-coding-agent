import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod/v4";
import { measureContract } from "../src/contract.mjs";

const helperUrl = process.env.HARNESS_AUDIT_SURFACE_HELPER
	? pathToFileURL(process.env.HARNESS_AUDIT_SURFACE_HELPER)
	: new URL(
			"../../../../node_modules/@octocodeai/octocode-mcp/skills/octocode-agentic/scripts/mcp-surface.mjs",
			import.meta.url,
		);
const { sizeCapture } = await import(helperUrl.href).catch(() => {
	throw new Error("Contract tests require the installed octocode-agentic helper or HARNESS_AUDIT_SURFACE_HELPER.");
});

const schema = () => ({
	type: "object",
	properties: { value: { type: "string", description: "The value to inspect." } },
	required: ["value"],
	additionalProperties: false,
});
const tool = (name = "inspect") => ({
	name,
	description: "Inspect the supplied value and return evidence.",
	inputSchema: schema(),
	outputSchema: schema(),
	annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
});
const capture = (tools = [tool()]) => ({
	initialize: { instructions: "Inspect supplied captures without execution." },
	toolsList: [{ result: { tools } }],
});
const codes = (result, severity) =>
	result.findings.filter((finding) => !severity || finding.severity === severity).map((finding) => finding.code);
const throwsCode = (input, code) =>
	assert.throws(
		() => measureContract(input, sizeCapture),
		(error) => error instanceof Error && error.code === code,
	);

test("accepts both capture handshakes and preserves exact helper measurements", () => {
	const original = capture();
	const result = measureContract(original, sizeCapture);
	const expected = sizeCapture({ capture: original, tools: original.toolsList[0].result.tools });
	assert.equal(result.status, "pass");
	assert.deepEqual(result.findings, []);
	assert.deepEqual(result.measurements, expected.totals);
	assert.deepEqual(result.tools, expected.tools);
	assert.deepEqual(Object.keys(result), ["status", "findings", "measurements", "tools", "limitations"]);
	const modern = { handshake: "discover", discover: original.initialize, toolsList: original.toolsList };
	assert.deepEqual(measureContract(modern, sizeCapture).measurements, result.measurements);
	assert.equal(measureContract({ ...original, handshake: "initialize" }, sizeCapture).status, "pass");
});

test("measures a tools/list page produced by the pinned SDK without executing the tool", async () => {
	const server = new McpServer({ name: "fixture", version: "1" }, { instructions: "Inspect one value." });
	const client = new Client({ name: "capture", version: "1" });
	const [local, remote] = InMemoryTransport.createLinkedPair();
	const fields = z.object({ value: z.string().describe("The value to inspect.") }).strict();
	let calls = 0;
	server.registerTool(
		"inspect",
		{
			description: tool().description,
			inputSchema: fields,
			outputSchema: fields,
			annotations: tool().annotations,
		},
		() => {
			calls++;
			return { content: [], structuredContent: { value: "unused" } };
		},
	);
	try {
		await server.connect(remote);
		await client.connect(local);
		const page = await client.listTools();
		const captured = { initialize: { instructions: client.getInstructions() }, toolsList: [{ result: page }] };
		const report = measureContract(captured, sizeCapture);
		assert.equal(report.status, "pass");
		assert.equal(report.measurements.tools, 1);
		assert.deepEqual(report.measurements, sizeCapture({ capture: captured, tools: page.tools }).totals);
		assert.equal(calls, 0);
	} finally {
		await Promise.all([client.close(), server.close()]);
	}
});

test("rejects malformed capture envelopes with stable, data-free errors", () => {
	for (const input of [
		null,
		[],
		{},
		{ initialize: {}, toolsList: [] },
		{ ...capture(), handshake: "secret-handshake" },
		{ ...capture(), handshake: "discover" },
		{ ...capture(), handshake: null },
		{ initialize: {}, toolsList: [{ result: {} }] },
		{ initialize: {}, toolsList: [null] },
		capture([null]),
		capture([{ name: { secret: "hidden" } }]),
	])
		throwsCode(input, "invalidCapture");
	assert.throws(
		() => measureContract({ ...capture(), handshake: "secret-handshake" }, sizeCapture),
		(error) => !error.message.includes("secret-handshake"),
	);
});

test("accepts an empty tool list as a warning, and enforces the total tool bound across pages", () => {
	const empty = measureContract(capture([]), sizeCapture);
	assert.deepEqual(codes(empty), ["empty_tools"]);
	assert.equal(empty.measurements.tools, 0);
	const many = Array.from({ length: 64 }, (_, i) => tool(`inspect_${i}`));
	assert.equal(measureContract(capture(many), sizeCapture).measurements.tools, 64);
	const over = capture(many);
	over.toolsList.push({ result: { tools: [tool("extra")] } });
	throwsCode(over, "captureLimit");
	throwsCode(capture([tool("x".repeat(129))]), "captureLimit");
});

test("detects duplicate names across pages without case-folding distinct names", () => {
	const input = capture([tool("inspect"), tool("INSPECT")]);
	input.toolsList.push({ result: { tools: [tool("inspect")] } });
	const result = measureContract(input, sizeCapture);
	assert.deepEqual(codes(result, "error"), ["duplicate_tool_name"]);
	assert.equal(result.findings[0].path, "/toolsList/1/result/tools/0/name");
	assert.equal(result.measurements.tools, 3);
});

test("reports recommended name syntax as compatibility warnings", () => {
	const result = measureContract(capture([tool("contains space"), tool("non_ascii_é"), tool("")]), sizeCapture);
	assert.deepEqual(codes(result), ["tool_name_format", "tool_name_format", "tool_name_format"]);
	assert.deepEqual(codes(result, "error"), []);
});

test("counts UTF-8 through the real helper instead of JavaScript string lengths", () => {
	const definition = tool();
	definition.description = "Résumé — ירושלים";
	definition.inputSchema.properties.value.description = "ערך";
	const input = capture([definition]);
	input.initialize.instructions = "Évaluer les données.";
	const result = measureContract(input, sizeCapture);
	assert.equal(result.tools[0].descriptionBytes, Buffer.byteLength(definition.description, "utf8"));
	assert.notEqual(result.tools[0].descriptionBytes, definition.description.length);
	assert.equal(result.tools[0].bytes, Buffer.byteLength(JSON.stringify(definition), "utf8"));
	assert.equal(result.measurements.instructionsBytes, Buffer.byteLength(input.initialize.instructions, "utf8"));
	assert.equal(result.measurements.surfaceBytes, result.measurements.toolBytes + result.measurements.instructionsBytes);
});

test("treats absent descriptions, output schema and annotations as warnings", () => {
	const input = capture([
		{ name: "inspect", inputSchema: { type: "object", properties: { path: { type: "string" } } } },
	]);
	delete input.initialize.instructions;
	const result = measureContract(input, sizeCapture);
	assert.deepEqual(codes(result), [
		"instructions_missing",
		"tool_description_missing",
		"field_description_missing",
		"output_schema_missing",
		"annotations_missing",
	]);
	assert.deepEqual(codes(result, "error"), []);
	assert.equal(result.status, "findings");
});

test("finds malformed declaration shapes without claiming full schema validation", () => {
	const definition = tool();
	definition.description = 1;
	definition.inputSchema = { type: "array" };
	definition.outputSchema = { type: "object", properties: [], required: ["value", "value"] };
	definition.annotations = { readOnlyHint: "yes", title: 42 };
	const result = measureContract(capture([definition]), sizeCapture);
	assert.deepEqual(codes(result, "error"), [
		"tool_description_invalid",
		"schema_object_required",
		"properties_object_required",
		"required_array_invalid",
		"annotation_hint_invalid",
		"annotation_title_invalid",
	]);
	assert.ok(result.limitations.some((line) => line.includes("do not establish JSON Schema validity")));
});

test("limits required-property advice to a simple closed object", () => {
	const definition = tool();
	definition.inputSchema.required = ["missing"];
	assert.ok(codes(measureContract(capture([definition]), sizeCapture)).includes("required_property_undeclared"));
	definition.inputSchema.additionalProperties = true;
	assert.ok(!codes(measureContract(capture([definition]), sizeCapture)).includes("required_property_undeclared"));
	definition.inputSchema.additionalProperties = false;
	definition.inputSchema.$ref = "#/$defs/input";
	assert.ok(!codes(measureContract(capture([definition]), sizeCapture)).includes("required_property_undeclared"));
});

test("bounds findings and keeps injected helper failures free of capture data", () => {
	const input = capture(Array.from({ length: 64 }, (_, i) => ({ name: `tool_${i}`, inputSchema: {} })));
	const result = measureContract(input, sizeCapture);
	assert.equal(result.findings.length, 128);
	assert.equal(result.findings.at(-1).code, "findings_truncated");
	assert.throws(
		() =>
			measureContract(capture(), () => {
				throw new Error("private capture contents");
			}),
		(error) => error.code === "measurementFailed" && !error.message.includes("private"),
	);
	assert.throws(
		() => measureContract(capture(), () => ({})),
		(error) => error.code === "measurementFailed",
	);
	assert.throws(
		() => measureContract(capture(), undefined),
		(error) => error.code === "invalidDependency",
	);
});
