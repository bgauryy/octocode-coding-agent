import { isRecord } from "@octocodeai/octocode-contracts/guards";

/** Whether a call has Pi's single-file `edit` shape (a top-level `path`, no `queries`), which an extension may still send. */
export const singleFileEdit = (input: unknown): input is Record<string, unknown> & { path: string } =>
	isRecord(input) && input.queries === undefined && typeof input.path === "string" && input.path !== "";
