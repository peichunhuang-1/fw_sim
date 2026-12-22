// The fixed assets folder fw and fw sim share on the host (fw's plan 2026-12-20): robots in <dir>/robots, mounted
// read-only at /robots on both sides, and worlds in <dir>/worlds. No setting picks it; FW_ASSETS_DIR overrides it
// (tests, CI), as it does for fw. A disk that is short of space is linked in its place. Nothing here imports vscode.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { HOST_ASSETS_REL } from "./shared/constants";

/** The host's assets folder: $FW_ASSETS_DIR, else ~/.local/share/fw/assets. */
export function assetsDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.FW_ASSETS_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(env.HOME || os.homedir(), HOST_ASSETS_REL);
}

/** The robots root: one folder per robot, named as its robot.yaml's name. */
export const robotsDir = (env: NodeJS.ProcessEnv = process.env): string => path.join(assetsDir(env), "robots");

/** The worlds: one folder per world, named as its world.yaml's name. */
export const worldsDir = (env: NodeJS.ProcessEnv = process.env): string => path.join(assetsDir(env), "worlds");

/** Makes the folder and its robots/ and worlds/ when they are not there, and lets others enter them: the world runs
 *  as another user in its container (the image's 1234). Returns the robots root. */
export function ensureAssetsDirs(env: NodeJS.ProcessEnv = process.env): string {
  const dir = assetsDir(env);
  for (const d of [dir, path.join(dir, "robots"), path.join(dir, "worlds")]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o755 });
    const mode = fs.statSync(d).mode;
    if ((mode & 0o005) !== 0o005) fs.chmodSync(d, (mode & 0o7777) | 0o005);
  }
  return path.join(dir, "robots");
}
