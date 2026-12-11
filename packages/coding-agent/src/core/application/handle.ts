import type { RustApplicationService } from "./rust-service.ts";

/** What a session's application port offers its hosts. */
export type ApplicationHandle = Pick<RustApplicationService, keyof RustApplicationService>;
