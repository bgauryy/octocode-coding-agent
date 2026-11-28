import { renderPrompt } from "../../../../core/prompt-template.ts";
import { readOnlyRole } from "../../../permission/read-only-role.ts";

/** The bash guidelines; a read-only role is not told the editing rules. */
export const bashGuidelines = (): string => renderPrompt("tools/bash/guidelines.md", { readOnly: readOnlyRole() });
