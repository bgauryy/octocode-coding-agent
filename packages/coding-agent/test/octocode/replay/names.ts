/** Isolate recorded tool contracts from today's native schemas and hook projections. */
export const replayToolName = (name: string): string => `recorded_${name}`;
