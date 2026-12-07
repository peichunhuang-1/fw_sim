// Filesystem path normalization utilities (no vscode dependency).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Resolve symlinks if the path exists, otherwise return the normalized absolute path. */
export function realPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** "~" and "~/x" expand to the user's home; an empty setting stays empty. */
export function expandHome(p: string, home = os.homedir()): string {
  const trimmed = (p || "").trim();
  if (!trimmed) return "";
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/")) return path.join(home, trimmed.slice(2));
  return path.resolve(trimmed);
}
