import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import type { Tool, ToolCall } from "../types.ts";
import { parseStringifiedContainers } from "./stringified-containers.ts";
import { validationFailure } from "./validation-errors.ts";
import { inferSchemaTypes, parseJsonContainer, resolveLocalRef } from "./json-schema-shape.ts";
import { getToolValidator, getValidator } from "./validation-compiler.ts";
import { loneStringItem, nearestEnumValue } from "./validation-aliases.ts";

export { formatValidationPath } from "./validation-errors.ts";

/** Validators for sub-schemas compiled with their root's `$defs`, so a `$ref` inside an alternative resolves. */
const scopedValidatorCache = new WeakMap<object, WeakMap<object, ReturnType<typeof Compile> | null>>();
const TYPEBOX_KIND = Symbol.for("TypeBox.Kind");

interface JsonSchemaObject {
	type?: string | string[];
	properties?: Record<string, JsonSchemaObject>;
	required?: string[];
	items?: JsonSchemaObject | JsonSchemaObject[];
	additionalProperties?: boolean | JsonSchemaObject;
	allOf?: JsonSchemaObject[];
	anyOf?: JsonSchemaObject[];
	oneOf?: JsonSchemaObject[];
	$defs?: Record<string, JsonSchemaObject>;
	definitions?: Record<string, JsonSchemaObject>;
}

function matchesJsonType(value: unknown, type: string): boolean {
	switch (type) {
		case "number":
			return typeof value === "number";
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "boolean":
			return typeof value === "boolean";
		case "string":
			return typeof value === "string";
		case "null":
			return value === null;
		case "array":
			return Array.isArray(value);
		case "object":
			return typeof value === "object" && value !== null && !Array.isArray(value);
		default:
			return false;
	}
}

function getSubSchemaValidator(
	schema: JsonSchemaObject,
	root?: JsonSchemaObject,
): ReturnType<typeof Compile> | undefined {
	// Resolve local JSON Pointer refs (e.g. #/properties/positive) against the root so branch
	// validation sees the referenced definition, not just $defs/definitions.
	const resolved = root && root !== schema ? (resolveLocalRef(schema, root) as JsonSchemaObject) : schema;
	const scope =
		root && root !== resolved
			? {
					...(root.$defs === undefined ? {} : { $defs: root.$defs }),
					...(root.definitions === undefined ? {} : { definitions: root.definitions }),
				}
			: {};
	if (!root || Object.keys(scope).length === 0) {
		try {
			return getValidator(resolved);
		} catch {
			return undefined;
		}
	}
	let byRoot = scopedValidatorCache.get(root);
	if (!byRoot) {
		byRoot = new WeakMap();
		scopedValidatorCache.set(root, byRoot);
	}
	if (byRoot.has(schema)) return byRoot.get(schema) ?? undefined;
	let validator: ReturnType<typeof Compile> | null;
	try {
		validator = Compile({ ...scope, ...resolved });
	} catch {
		validator = null;
	}
	byRoot.set(schema, validator);
	return validator ?? undefined;
}

function coercePrimitiveByType(value: unknown, type: string): unknown {
	switch (type) {
		case "number": {
			if (value === null) {
				return 0;
			}
			if (typeof value === "string" && value.trim() !== "") {
				const parsed = Number(value);
				if (Number.isFinite(parsed)) {
					return parsed;
				}
			}
			if (typeof value === "boolean") {
				return value ? 1 : 0;
			}
			return value;
		}
		case "integer": {
			if (value === null) {
				return 0;
			}
			if (typeof value === "string" && value.trim() !== "") {
				const parsed = Number(value);
				if (Number.isInteger(parsed)) {
					return parsed;
				}
			}
			if (typeof value === "boolean") {
				return value ? 1 : 0;
			}
			return value;
		}
		case "boolean": {
			if (value === null) {
				return false;
			}
			if (typeof value === "string") {
				if (value === "true") {
					return true;
				}
				if (value === "false") {
					return false;
				}
			}
			if (typeof value === "number") {
				if (value === 1) {
					return true;
				}
				if (value === 0) {
					return false;
				}
			}
			return value;
		}
		case "string": {
			if (value === null) {
				return "";
			}
			if (typeof value === "number" || typeof value === "boolean") {
				return String(value);
			}
			return value;
		}
		case "null": {
			if (value === "" || value === 0 || value === false) {
				return null;
			}
			return value;
		}
		case "array":
		case "object":
			return parseJsonContainer(value, type);
		default:
			return value;
	}
}

function applySchemaObjectCoercion(
	value: Record<string, unknown>,
	schema: JsonSchemaObject,
	root: JsonSchemaObject,
): void {
	const properties = schema.properties;
	const definedKeys = new Set<string>(properties ? Object.keys(properties) : []);

	if (properties) {
		for (const [key, propertySchema] of Object.entries(properties)) {
			if (!(key in value)) {
				continue;
			}
			value[key] = coerceWithJsonSchema(value[key], propertySchema, root);
		}
	}

	if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
		for (const [key, propertyValue] of Object.entries(value)) {
			if (definedKeys.has(key)) {
				continue;
			}
			value[key] = coerceWithJsonSchema(propertyValue, schema.additionalProperties, root);
		}
	}
}

function applySchemaArrayCoercion(value: unknown[], schema: JsonSchemaObject, root: JsonSchemaObject): void {
	if (Array.isArray(schema.items)) {
		for (let index = 0; index < value.length; index++) {
			const itemSchema = schema.items[index];
			if (!itemSchema) {
				continue;
			}
			value[index] = coerceWithJsonSchema(value[index], itemSchema, root);
		}
		return;
	}

	if (schema.items && typeof schema.items === "object") {
		for (let index = 0; index < value.length; index++) {
			value[index] = coerceWithJsonSchema(value[index], schema.items, root);
		}
	}
}

function coerceWithUnionSchema(value: unknown, schemas: JsonSchemaObject[], root: JsonSchemaObject): unknown {
	for (const schema of schemas) {
		const validator = getSubSchemaValidator(schema, root);
		if (validator?.Check(value)) {
			return value;
		}
	}

	for (const schema of schemas) {
		const candidate = structuredClone(value);
		const coerced = coerceWithJsonSchema(candidate, schema, root);
		const validator = getSubSchemaValidator(schema, root);
		if (validator?.Check(coerced)) {
			return coerced;
		}
	}
	return value;
}

/** `value` coerced toward `schema`; `root` is the tool's whole schema, against which local `$ref`s resolve. */
function coerceWithJsonSchema(value: unknown, declared: JsonSchemaObject, root: JsonSchemaObject): unknown {
	const schema = resolveLocalRef(declared, root) as JsonSchemaObject;
	if (typeof schema !== "object" || schema === null) return value;
	let nextValue = value;

	if (Array.isArray(schema.allOf)) {
		for (const nested of schema.allOf) {
			nextValue = coerceWithJsonSchema(nextValue, nested, root);
		}
	}

	if (Array.isArray(schema.anyOf)) {
		nextValue = coerceWithUnionSchema(nextValue, schema.anyOf, root);
	}

	if (Array.isArray(schema.oneOf)) {
		nextValue = coerceWithUnionSchema(nextValue, schema.oneOf, root);
	}

	const schemaTypes = inferSchemaTypes(schema as Record<string, unknown>);
	const matchesUnionMember =
		schemaTypes.length > 1 && schemaTypes.some((schemaType) => matchesJsonType(nextValue, schemaType));
	if (schemaTypes.length > 0 && !matchesUnionMember) {
		for (const schemaType of schemaTypes) {
			const candidate = coercePrimitiveByType(nextValue, schemaType);
			if (candidate !== nextValue) {
				nextValue = candidate;
				break;
			}
		}
	}

	if (schemaTypes.includes("string")) nextValue = nearestEnumValue(nextValue, schema);
	if (schemaTypes.includes("array")) nextValue = loneStringItem(nextValue, schema);

	if (
		schemaTypes.includes("object") &&
		typeof nextValue === "object" &&
		nextValue !== null &&
		!Array.isArray(nextValue)
	) {
		applySchemaObjectCoercion(nextValue as Record<string, unknown>, schema, root);
	}

	if (schemaTypes.includes("array") && Array.isArray(nextValue)) {
		applySchemaArrayCoercion(nextValue, schema, root);
	}

	return nextValue;
}

function normalizeOptionalNulls(value: unknown, schema: JsonSchemaObject): void {
	if (Array.isArray(value)) {
		if (Array.isArray(schema.items)) {
			for (let index = 0; index < value.length; index++) {
				const itemSchema = schema.items[index];
				if (itemSchema) normalizeOptionalNulls(value[index], itemSchema);
			}
		} else if (schema.items) {
			for (const item of value) normalizeOptionalNulls(item, schema.items);
		}
		return;
	}
	if (typeof value !== "object" || value === null || !schema.properties) return;

	const object = value as Record<string, unknown>;
	const required = new Set(schema.required);
	for (const [key, propertySchema] of Object.entries(schema.properties)) {
		if (!(key in object)) continue;
		if (
			object[key] === null &&
			!required.has(key) &&
			typeof (propertySchema as { $ref?: unknown }).$ref !== "string" &&
			getSubSchemaValidator(propertySchema)?.Check(null) === false
		) {
			delete object[key];
		} else {
			normalizeOptionalNulls(object[key], propertySchema);
		}
	}
}

/**
 * Finds a tool by name and validates the tool call arguments against its TypeBox schema
 * @param tools Array of tool definitions
 * @param toolCall The tool call from the LLM
 * @returns The validated arguments
 * @throws Error if tool is not found or validation fails
 */
export function validateToolCall(tools: Tool[], toolCall: ToolCall): any {
	const tool = tools.find((t) => t.name === toolCall.name);
	if (!tool) {
		throw new Error(`Tool "${toolCall.name}" not found`);
	}
	return validateToolArguments(tool, toolCall);
}

/** Appended to a malformed-arguments error: resending the same long text tends to fail the same way. */
const INVALID_ARGUMENTS_NEXT_STEP =
	"Send the call again as one valid JSON object. If it is long, split it into several smaller calls: closing brackets and quotes are most often lost in long, deeply nested text.";

/**
 * Validates tool call arguments against the tool's TypeBox schema
 * @param tool The tool definition with TypeBox schema
 * @param toolCall The tool call from the LLM
 * @param prepareArguments Optional tool normalizer applied once to a private copy of the decoded arguments
 * @returns The validated (and potentially coerced) arguments
 * @throws Error with formatted message if validation fails
 */
export function validateToolArguments(
	tool: Tool,
	toolCall: ToolCall,
	prepareArguments?: (args: ToolCall["arguments"]) => unknown,
): any {
	if (toolCall.argumentsError) {
		throw new Error(
			`Invalid arguments for tool "${toolCall.name}": ${toolCall.argumentsError}\n\n${INVALID_ARGUMENTS_NEXT_STEP}`,
		);
	}
	const schema = tool.validationParameters ?? tool.parameters;
	let input = toolCall.arguments;
	if (prepareArguments) {
		const modelArgs = structuredClone(input);
		// Strict providers encode omitted fields as null. Resolve those before a tool interprets its operands.
		if (tool.coerceArguments !== false) normalizeOptionalNulls(modelArgs, schema);
		input = prepareArguments(modelArgs) as ToolCall["arguments"];
	}
	let args = structuredClone(input);
	const validator = getToolValidator(schema, tool.name);
	if (tool.coerceArguments === false) {
		if (validator.Check(args)) return args;
		// The one repair of an external schema: a container field sent as a JSON string, only for a call that failed.
		const recovered = structuredClone(input);
		if (parseStringifiedContainers(recovered, schema) && validator.Check(recovered)) return recovered;
		throw validationFailure(tool, { ...toolCall, arguments: input }, validator, args, schema);
	}
	normalizeOptionalNulls(args, schema);
	Value.Convert(schema, args);

	if (!Object.getOwnPropertySymbols(schema).includes(TYPEBOX_KIND)) {
		const coerced = coerceWithJsonSchema(args, schema, schema);
		if (coerced !== args) {
			if (typeof args === "object" && args !== null && typeof coerced === "object" && coerced !== null) {
				for (const key of Object.keys(args)) {
					delete args[key];
				}
				Object.assign(args, coerced);
			} else {
				return validator.Check(coerced) ? coerced : args;
			}
		}
	}

	if (validator.Check(args)) {
		return args;
	}
	// A successful union branch keeps its unconstrained fields; container recovery is only a fallback.
	const recovered = structuredClone(input);
	if (parseStringifiedContainers(recovered, schema)) {
		normalizeOptionalNulls(recovered, schema);
		Value.Convert(schema, recovered);
		if (validator.Check(recovered)) return recovered;
		args = recovered;
	}
	throw validationFailure(tool, { ...toolCall, arguments: input }, validator, args, schema);
}
