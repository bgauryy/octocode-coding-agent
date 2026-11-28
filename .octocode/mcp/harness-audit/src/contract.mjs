const MAX_TOOLS = 64;
const MAX_FINDINGS = 128;
const NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const HINTS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"];

const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" && value.trim().length > 0;
const failure = (code, message) => Object.assign(new Error(message), { code });

function captureTools(capture) {
	if (!object(capture)) throw failure("invalidCapture", "Expected a capture object.");
	const handshake = capture.handshake === undefined ? "initialize" : capture.handshake;
	if (
		(handshake !== "initialize" && handshake !== "discover") ||
		!object(capture[handshake]) ||
		!Array.isArray(capture.toolsList) ||
		capture.toolsList.length === 0
	) {
		throw failure("invalidCapture", "Expected a handshake result and non-empty toolsList pages.");
	}
	const entries = [];
	for (const [pageIndex, page] of capture.toolsList.entries()) {
		if (!object(page) || !object(page.result) || !Array.isArray(page.result.tools)) {
			throw failure("invalidCapture", "Every toolsList page must contain result.tools as an array.");
		}
		if (entries.length + page.result.tools.length > MAX_TOOLS) {
			throw failure("captureLimit", "A capture may contain at most 64 tools.");
		}
		for (const [toolIndex, tool] of page.result.tools.entries()) {
			if (!object(tool) || typeof tool.name !== "string") {
				throw failure("invalidCapture", "Every captured tool must be an object with a string name.");
			}
			if (tool.name.length > 128) {
				throw failure("captureLimit", "This audit accepts tool names of at most 128 characters.");
			}
			entries.push({ tool, path: `/toolsList/${pageIndex}/result/tools/${toolIndex}` });
		}
	}
	return { handshake, entries };
}

function findingCollector() {
	const findings = [];
	let overflow = false;
	return {
		add(severity, code, path, message) {
			if (findings.length < MAX_FINDINGS) findings.push({ severity, code, path, message });
			else overflow = true;
		},
		finish() {
			if (overflow) {
				findings[MAX_FINDINGS - 1] = {
					severity: "warning",
					code: "findings_truncated",
					path: "/",
					message: "Findings are limited to 128 entries; review a smaller capture for the remaining findings.",
				};
			}
			return findings;
		},
	};
}

function reviewSchema(schema, path, add) {
	if (!object(schema) || schema.type !== "object") {
		add("error", "schema_object_required", path, "Tool schemas must be objects declaring type object.");
		return;
	}
	if (schema.properties !== undefined) {
		if (!object(schema.properties)) {
			add("error", "properties_object_required", `${path}/properties`, "Schema properties must be an object.");
		} else if (Object.values(schema.properties).some((field) => !object(field) || !text(field.description))) {
			add(
				"warning",
				"field_description_missing",
				`${path}/properties`,
				"One or more direct fields have no non-empty description; referenced descriptions are not resolved.",
			);
		}
	}
	if (schema.required !== undefined) {
		if (
			!Array.isArray(schema.required) ||
			!schema.required.every((name) => typeof name === "string") ||
			new Set(schema.required).size !== schema.required.length
		) {
			add("error", "required_array_invalid", `${path}/required`, "Schema required must contain unique string names.");
		} else if (
			schema.additionalProperties === false &&
			object(schema.properties) &&
			schema.patternProperties === undefined &&
			schema.$ref === undefined &&
			schema.required.some((name) => !Object.hasOwn(schema.properties, name))
		) {
			add(
				"warning",
				"required_property_undeclared",
				`${path}/required`,
				"A closed object requires a field absent from its direct properties; review the schema composition.",
			);
		}
	}
}

function reviewAnnotations(annotations, path, add) {
	if (annotations === undefined) {
		add("warning", "annotations_missing", path, "Behavior annotations are absent; effects still require code review.");
		return;
	}
	if (!object(annotations)) {
		add("error", "annotations_object_required", path, "Annotations must be an object when provided.");
		return;
	}
	if (HINTS.some((hint) => annotations[hint] !== undefined && typeof annotations[hint] !== "boolean")) {
		add("error", "annotation_hint_invalid", path, "Provided behavior hints must be boolean values.");
	}
	if (annotations.title !== undefined && typeof annotations.title !== "string") {
		add("error", "annotation_title_invalid", path, "An annotation title must be a string when provided.");
	}
}

function reviewTool(tool, path, seen, add) {
	if (!NAME_PATTERN.test(tool.name)) {
		add("warning", "tool_name_format", `${path}/name`, "Tool name is outside the recommended ASCII naming format.");
	}
	if (seen.has(tool.name)) {
		add(
			"error",
			"duplicate_tool_name",
			`${path}/name`,
			"The capture repeats a tool name; calls cannot identify it uniquely.",
		);
	}
	seen.add(tool.name);
	if (tool.description !== undefined && typeof tool.description !== "string") {
		add(
			"error",
			"tool_description_invalid",
			`${path}/description`,
			"A tool description must be a string when provided.",
		);
	} else if (!text(tool.description)) {
		add("warning", "tool_description_missing", `${path}/description`, "A non-empty tool description is missing.");
	}
	reviewSchema(tool.inputSchema, `${path}/inputSchema`, add);
	if (tool.outputSchema === undefined) {
		add(
			"warning",
			"output_schema_missing",
			`${path}/outputSchema`,
			"No output schema is supplied for structured results.",
		);
	} else {
		reviewSchema(tool.outputSchema, `${path}/outputSchema`, add);
	}
	reviewAnnotations(tool.annotations, `${path}/annotations`, add);
}

/**
 * Review a caller-bounded, JSON-decoded capture without opening files or running a server.
 * The caller injects the trusted octocode-agentic sizeCapture export; no alternate byte estimator is used.
 */
export function measureContract(capture, sizeCapture) {
	if (typeof sizeCapture !== "function")
		throw failure("invalidDependency", "A trusted sizeCapture function is required.");
	const { handshake, entries } = captureTools(capture);
	const collector = findingCollector();
	const { add } = collector;
	const instructions = capture[handshake].instructions;
	if (instructions !== undefined && typeof instructions !== "string") {
		add(
			"error",
			"instructions_invalid",
			`/${handshake}/instructions`,
			"Server instructions must be a string when provided.",
		);
	} else if (!text(instructions)) {
		add("warning", "instructions_missing", `/${handshake}/instructions`, "Non-empty server instructions are missing.");
	}
	if (entries.length === 0) add("warning", "empty_tools", "/toolsList", "The capture contains no tools to review.");
	const seen = new Set();
	for (const { tool, path } of entries) reviewTool(tool, path, seen, add);
	let sized;
	try {
		sized = sizeCapture({ capture, tools: entries.map(({ tool }) => tool) });
	} catch {
		throw failure("measurementFailed", "The trusted measurement helper could not size this capture.");
	}
	if (!object(sized) || !object(sized.totals) || !Array.isArray(sized.tools)) {
		throw failure("measurementFailed", "The trusted measurement helper returned an unsupported result.");
	}
	const findings = collector.finish();
	return {
		status: findings.length === 0 ? "pass" : "findings",
		findings,
		measurements: { ...sized.totals },
		tools: sized.tools,
		limitations: [
			"Static capture review only; no server was started or called.",
			"Shallow checks do not establish JSON Schema validity, permission enforcement, behavior or description quality.",
			"Field-description checks cover direct properties only; schema references and compositions are not resolved.",
			"Name-format recommendations are compatibility warnings, not protocol-invalidity claims.",
			"Measurements are UTF-8 bytes, not tokens, latency or proof of task success; caller enforces capture byte/depth limits.",
		],
	};
}
