import { type HostPortRegistry, registerRunPorts } from "../../../core/rust-core/host-ports.ts";
import type { RunHost } from "./index.ts";

/** The run hosts of one pool, served on a `HostPortRegistry`: a call is routed to the host of its run. */
export class RunHosts {
	readonly #hosts = new Map<string, RunHost>();
	readonly #unregister: () => void;

	constructor(registry: HostPortRegistry) {
		this.#unregister = registerRunPorts(registry, (runId) => this.#hosts.get(runId)?.handlers, [
			"tool.execute",
			"model.stream",
		]);
	}

	/** Serves `host`'s run; a run id has one host. */
	add(host: RunHost): void {
		if (this.#hosts.has(host.runId)) throw new Error(`a run host already serves run ${host.runId}`);
		this.#hosts.set(host.runId, host);
	}

	get(runId: string): RunHost | undefined {
		return this.#hosts.get(runId);
	}

	/** Stops serving the run and disposes its host. */
	async remove(runId: string): Promise<void> {
		const host = this.#hosts.get(runId);
		this.#hosts.delete(runId);
		await host?.dispose();
	}

	/** Disposes every host and releases the ports. */
	async dispose(): Promise<void> {
		this.#unregister();
		const hosts = [...this.#hosts.values()];
		this.#hosts.clear();
		await Promise.allSettled(hosts.map((host) => host.dispose()));
	}
}
