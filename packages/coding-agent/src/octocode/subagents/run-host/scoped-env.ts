import { AsyncLocalStorage } from "node:async_hooks";
import { outsideChildRun } from "../../../core/rust-core/child-run.ts";

/**
 * The environment of the code a run host runs. A process child reads its whole configuration (role, read-only, lean,
 * hooks mode, permission mode and grants, prompt roots, skill and MCP handoff files, cache keys) from its own
 * `process.env`. An in-process child has no environment of its own, so its code runs inside `runWithEnv(env, ...)`:
 * while it does, every read, write, deletion and enumeration of `process.env` (from any module, with no parameter
 * passed) goes to `env`, a private copy. The scope follows the async context, so a timer, a promise continuation or
 * an event handler the child starts keeps its environment, and two children in one process never see each other's.
 *
 * Outside a scope `process.env` is the real environment, unchanged. What a scope does not reach is what does not read
 * `process.env` in JavaScript: native lookups such as `os.homedir()` (they read the real `HOME`), and a listener one
 * run registers that another run's code calls (it runs in the caller's scope, not its own).
 */
const store = new AsyncLocalStorage<NodeJS.ProcessEnv>();
const real = process.env;
let installed = false;

const target = (): NodeJS.ProcessEnv => store.getStore() ?? real;

const view: NodeJS.ProcessEnv = new Proxy(real, {
	get: (_, key) => Reflect.get(target(), key),
	set: (_, key, value) => Reflect.set(target(), key, value),
	has: (_, key) => Reflect.has(target(), key),
	deleteProperty: (_, key) => Reflect.deleteProperty(target(), key),
	ownKeys: () => Reflect.ownKeys(target()),
	defineProperty: (_, key, descriptor) => Reflect.defineProperty(target(), key, descriptor),
	getOwnPropertyDescriptor: (_, key) => {
		const found = Reflect.getOwnPropertyDescriptor(target(), key);
		return found ? { ...found, configurable: true } : undefined;
	},
});

/** Makes `process.env` honour `runWithEnv` scopes. Idempotent; the first run host calls it. */
function installScopedEnv(): void {
	if (installed) return;
	process.env = view;
	installed = true;
}

/** One run's environment: `run` executes code with it as `process.env`; `env` is the private copy that code reads and writes. */
export interface EnvScope {
	readonly env: NodeJS.ProcessEnv;
	run<T>(fn: () => T): T;
}

/** A scope over a copy of `env`, so what the run writes never leaks out. */
export function createEnvScope(env: NodeJS.ProcessEnv): EnvScope {
	installScopedEnv();
	const own = { ...env };
	return { env: own, run: (fn) => store.run(own, fn) };
}

/** The environment of the run the caller is in, or undefined outside a run host. */
export function currentRunEnv(): NodeJS.ProcessEnv | undefined {
	return store.getStore();
}

/**
 * Runs `fn` as the host process runs: outside every run's environment, and outside the child's binding to its runtime
 * (a run the parent starts from there is the parent's own). A child's call into its parent (a dialog, a notice) goes
 * through it.
 */
export function outsideRunEnv<T>(fn: () => T): T {
	return store.exit(() => outsideChildRun(fn));
}
