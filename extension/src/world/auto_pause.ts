// Auto-pause helper for scene-mutating edits (robots, objects, world.yaml).
// Nothing here imports vscode so it can be unit-tested directly in Node.

export interface PausableWorld {
  readonly running: boolean;
  readonly state: { readonly status?: { readonly paused: boolean } };
  request(cmd: string, fields?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>;
  log(text: string): void;
}

export type WarnHandler = (message: string) => unknown;

/**
 * Ensures the world is paused before a scene-mutating operation.
 * If the world is running and not paused, automatically pauses it, logs the action, and fires a non-blocking
 * warning notification. Returns true when an automatic pause was performed.
 */
export async function ensurePausedForEdit(ctl: PausableWorld, what: string, warn?: WarnHandler): Promise<boolean> {
  if (!ctl.running || ctl.state.status?.paused) return false;
  await ctl.request("pause");
  const msg = `The world was automatically paused to ${what}. Resume when ready.`;
  ctl.log(msg);
  if (warn) void warn(`fw sim: ${msg}`);
  return true;
}
