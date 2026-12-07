// Formatting and error-message helpers shared across UI views and commands.

export function formatSeconds(tNs: number): string {
  return `${(tNs / 1e9).toFixed(3)} s`;
}

/** Alias kept for concise callers and backwards compatibility. */
export const secs = formatSeconds;

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
