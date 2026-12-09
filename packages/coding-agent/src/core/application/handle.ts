import type { ApplicationService } from "./service.ts";

/**
 * What a session's application port offers its hosts: the public members both implementations share, the TypeScript
 * projection (`ApplicationService`, for sessions nothing watches) and the Rust one (`RustApplicationService`).
 */
export type ApplicationHandle = Pick<ApplicationService, keyof ApplicationService>;
