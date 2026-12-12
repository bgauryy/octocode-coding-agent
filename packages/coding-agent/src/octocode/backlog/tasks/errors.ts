import type { BacklogTask } from "@octocodeai/octocode-contracts/backlogs";
import { BacklogError } from "../item.ts";

/** A task refusal; a version conflict carries the current task. */
export class TaskError extends BacklogError {
	readonly task?: BacklogTask;
	constructor(message: string, task?: BacklogTask) {
		super(message);
		this.task = task;
	}
}
