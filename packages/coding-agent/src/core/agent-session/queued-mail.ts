import type { Agent } from "@octocodeai/octocode-agent-core";
import type { CustomMessage } from "../messages.ts";

type Queue = Pick<Agent, "hasQueuedMessage">;

/** The agent owns delivery. This index lets a sender replace a waiting report by its original details object. */
export class QueuedMail {
	private readonly steering = new Set<CustomMessage>();
	private readonly byDetails = new Map<object, Set<CustomMessage>>();

	add(message: CustomMessage, steering: boolean): void {
		if (steering) this.steering.add(message);
		const key = message.details;
		if (!key || typeof key !== "object") return;
		let bucket = this.byDetails.get(key);
		if (!bucket) this.byDetails.set(key, (bucket = new Set()));
		bucket.add(message);
	}

	take(message: CustomMessage): void {
		this.steering.delete(message);
		const key = message.details;
		if (!key || typeof key !== "object") return;
		const bucket = this.byDetails.get(key);
		if (bucket?.delete(message) && !bucket.size) this.byDetails.delete(key);
	}

	clear(): void {
		this.steering.clear();
		this.byDetails.clear();
	}

	waiting(agent: Queue): boolean {
		for (const message of this.steering) {
			if (agent.hasQueuedMessage(message)) return true;
			this.take(message);
		}
		return false;
	}

	find(details: object, agent: Queue): CustomMessage | undefined {
		const bucket = this.byDetails.get(details);
		if (bucket)
			for (const message of bucket) {
				if (agent.hasQueuedMessage(message)) return message;
				this.take(message);
			}
		return undefined;
	}
}
