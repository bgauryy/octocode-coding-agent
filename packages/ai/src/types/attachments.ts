import type { DocumentContent } from "./content.ts";
import type { ImageContent } from "./messages.ts";

/** A file the user attaches to a prompt: an image or a document. */
export type PromptAttachment = ImageContent | DocumentContent;
