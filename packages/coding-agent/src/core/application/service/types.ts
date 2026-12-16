import type {
	ApplicationCommand,
	ApplicationOperation,
	ApplicationOperationArgs,
	ApplicationOperationResult,
	ApplicationReceipt,
} from "@octocodeai/octocode-contracts";
import type { ApplicationOperations } from "../session-port.ts";

export type OperationName = ApplicationOperation<ApplicationOperations>;
export type OperationArgs<K extends OperationName> = ApplicationOperationArgs<ApplicationOperations, K>;
export type OperationResult<K extends OperationName> = ApplicationOperationResult<ApplicationOperations, K>;

/** Durable receipts; both writes wait for another process's write lock without holding the thread. */
export interface ApplicationReceiptStore {
	/** Records the command as accepted, or finds the receipt already recorded under its id (`fresh: false`). */
	begin(command: ApplicationCommand): Promise<{
		fresh: boolean;
		receipt: ApplicationReceipt;
	}>;
	finish(id: string, status: "completed" | "failed", message?: string): Promise<ApplicationReceipt>;
}

export type ToolOutputProjector = (owner: string, result: unknown) => string | undefined;
