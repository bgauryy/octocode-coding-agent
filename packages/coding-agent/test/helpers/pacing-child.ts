/**
 * A stand-in for one Octocode process in the pacing tests: takes `COUNT` slots of one key against the database file in
 * `DB_FILE` and prints the time each was admitted, as JSON. Run with the source resolver (`request-pacer-process.test.ts`).
 */
import { agentDbPacingStore, RequestPacer } from "../../src/core/model-runtime/request-pacer.ts";
import { openAgentDb } from "../../src/storage/database.ts";

const agent = openAgentDb(process.env.DB_FILE);
const store = agentDbPacingStore({ ...process.env }, () => agent);
const pacer = new RequestPacer(() => store);
const times: number[] = [];
// LEARN_REMAINING and LEARN_RESET_MS make this process hear a response's rate-limit headers first.
if (process.env.LEARN_REMAINING) {
	pacer.learn(
		"p/m/k",
		{
			requestsRemaining: Number(process.env.LEARN_REMAINING),
			resetAt: Date.now() + Number(process.env.LEARN_RESET_MS),
		},
		false,
	);
}
for (let i = 0; i < Number(process.env.COUNT); i++) {
	await pacer.take("p/m/k", Number(process.env.RPM), { provider: "p" });
	times.push(Date.now());
}
agent.close();
process.stdout.write(JSON.stringify(times));
