import type { AgentTool } from "@octocodeai/octocode-agent-core";
import type { ModelsSimpleStreamOptions } from "@octocodeai/octocode-ai";
import type { AgentSessionConfig } from "./types.ts";

/**
 * The declared tools as compared text (`JSON.stringify` of their names, descriptions and parameters), kept per tools
 * array and per tool: the agent state copies the array on every set, never in place, and a request's loadout declares
 * the same registered tool objects again, none changed in place.
 */
const declarations = new WeakMap<readonly AgentTool[], string>();
const declaration = new WeakMap<AgentTool, string>();
const roleVariantSets = new WeakMap<readonly AgentTool[], Set<string>>();

export function roleVariantSet(tools: readonly AgentTool[]): Set<string> {
	let cached = roleVariantSets.get(tools);
	if (cached === undefined) {
		cached = new Set(tools.filter((tool) => tool.roleVariant).map((tool) => tool.name));
		roleVariantSets.set(tools, cached);
	}
	return cached;
}

export function toolDeclarations(tools: readonly AgentTool[]): string {
	let text = declarations.get(tools);
	if (text === undefined) {
		const each = tools.map((tool) => {
			let own = declaration.get(tool);
			if (own === undefined) {
				const { name, description, parameters } = tool;
				own = JSON.stringify({ name, description, parameters });
				declaration.set(tool, own);
			}
			return own;
		});
		text = `[${each.join(",")}]`;
		declarations.set(tools, text);
	}
	return text;
}

export function observeModelStream<T extends AsyncIterable<{ type?: string }>>(
	stream: T,
	turnWait: NonNullable<AgentSessionConfig["modelWaitRef"]>["current"],
): T {
	if (!turnWait) return stream;
	const note = (event: { type?: string } | undefined) => {
		if (!event) return;
		if (event.type === "done" || event.type === "error") turnWait.stop();
		else turnWait.recordActivity();
	};
	const pushable = stream as T & {
		push?: (event: { type?: string }) => void;
		end?: (result?: unknown) => void;
	};
	if (typeof pushable.push === "function") {
		const origPush = pushable.push.bind(pushable);
		pushable.push = (event) => {
			note(event);
			origPush(event);
		};
		if (typeof pushable.end === "function") {
			const origEnd = pushable.end.bind(pushable);
			pushable.end = (result) => {
				turnWait.stop();
				origEnd(result);
			};
		}
		return stream;
	}
	const origIter = stream[Symbol.asyncIterator].bind(stream);
	return new Proxy(stream, {
		get(target, prop, receiver) {
			if (prop === Symbol.asyncIterator) {
				return async function* () {
					const iter = origIter();
					while (true) {
						const step = await iter.next();
						if (step.done) break;
						note(step.value);
						yield step.value;
					}
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

export function withModelWaitHooks(
	traced: ModelsSimpleStreamOptions,
	turnWait: NonNullable<AgentSessionConfig["modelWaitRef"]>["current"],
): Partial<ModelsSimpleStreamOptions> {
	if (!turnWait) return {};
	return {
		onPayload: async (payload, payloadModel) => {
			const replaced = await traced.onPayload?.(payload, payloadModel);
			turnWait.requestSent();
			return replaced;
		},
		onTransportRetry: async () => {
			await traced.onTransportRetry?.();
			turnWait.requestSent();
		},
		onRateLimit: async (delay) => {
			turnWait.stop();
			await traced.onRateLimit?.(delay);
		},
		onResponse: async (response, responseModel) => {
			turnWait.recordActivity();
			await traced.onResponse?.(response, responseModel);
		},
	};
}
