import { renderPrompt } from "../../../../core/prompt-template.ts";
import { readOnlyRole } from "../../../shared/read-only-env.ts";

/** The bash guidelines; a read-only role is not told the editing rules. */
export const bashGuidelines = (): string => renderPrompt("tools/bash/guidelines.md", { readOnly: readOnlyRole() });
