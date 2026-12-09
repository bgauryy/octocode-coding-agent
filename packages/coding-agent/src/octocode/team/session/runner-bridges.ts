import { openRunnerBridge } from "../runner-bridge.ts";
import type { RunnerMemberInput } from "../runner-member.ts";

type BridgeArgs = Parameters<typeof openRunnerBridge>;

/** Opens a runner's mailbox once per id; closing it (once, however often asked) frees the id for the next. */
export async function openTrackedRunnerBridge(
	open: Set<string>,
	host: BridgeArgs[0],
	input: RunnerMemberInput,
	vouch: BridgeArgs[2],
) {
	if (open.has(input.id)) throw new Error(`The runner mailbox ${input.id} is already open.`);
	open.add(input.id);
	try {
		const bridge = await openRunnerBridge(host, input, vouch);
		let closing: Promise<void> | undefined;
		return {
			...bridge,
			close: () =>
				(closing ??= (async () => {
					try {
						await bridge.close();
					} finally {
						open.delete(input.id);
					}
				})()),
		};
	} catch (error) {
		open.delete(input.id);
		throw error;
	}
}
