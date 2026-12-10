// Formatting, HTML escaping, rounding, and error-message helpers shared across host and webviews (zero Node/vscode deps).

const HTML_ESCAPE: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function formatSeconds(tNs: number): string {
  return `${(tNs / 1e9).toFixed(3)} s`;
}

/** Alias kept for concise callers and backwards compatibility. */
export const secs = formatSeconds;

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPE[c] ?? c);
}

export function roundNum(n: number, decimals = 3): number {
  const f = 10 ** decimals;
  const r = Math.round(n * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

export function snapValue(v: number, step: number): number {
  if (!Number.isFinite(step) || step <= 0) return roundNum(v);
  return roundNum(Math.round(v / step) * step);
}
