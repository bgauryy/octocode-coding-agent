import { parentPort, workerData } from "node:worker_threads";
import { openDatabase, pressureEpisodes } from "../../src/api.ts";

const { locations, keys, go } = workerData as {
	locations: Parameters<typeof openDatabase>[0];
	keys: number;
	go: SharedArrayBuffer;
};
const agent = openDatabase(locations);
try {
	parentPort!.postMessage("ready");
	if (Atomics.wait(new Int32Array(go), 0, 0, 10_000) === "timed-out") throw new Error("Race start timed out");
	const actions: string[] = [];
	for (let index = 0; index < keys; index++)
		actions.push(
			pressureEpisodes.claim(agent.db, {
				workspaceId: "w1",
				rule: "r",
				key: `k${index}`,
				value: 5,
				enter: 3,
				exit: 2,
				now: 0,
				cooldownMs: 60_000,
				escalates: false,
				acted: false,
				sample: "",
			}),
		);
	parentPort!.postMessage(actions);
} finally {
	agent.close();
}
