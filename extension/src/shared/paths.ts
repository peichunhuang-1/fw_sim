// Filesystem path normalization utilities (no vscode dependency).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { IN_CONTAINER, robotDir } from "./constants";
import { type AssetScope } from "./types";

/** Normalize OS path separators to POSIX forward slashes (for container/URL paths). */
export function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** Map a host robot.yaml path to its container mount path under /robots/<robotName>. */
export function mapContainerRobotYaml(robotName: string, hostRobotYaml: string, hostRobotFolder: string): string {
  const rel = toPosix(path.relative(hostRobotFolder, hostRobotYaml));
  return `${robotDir(robotName)}/${rel}`;
}

/** Map a resolved asset file path to its container mount path (/scene or /assets/global). */
export function mapContainerAssetPath(
  hostPath: string,
  scope: AssetScope,
  worldFolder: string,
  resolvedGlobalAssetsRoot: string,
): string {
  const base = scope === "project" ? path.resolve(worldFolder) : path.resolve(resolvedGlobalAssetsRoot);
  const relRaw = path.relative(base, path.resolve(hostPath));
  if (relRaw === ".." || relRaw.startsWith(`..${path.sep}`) || path.isAbsolute(relRaw)) {
    throw new Error(`asset path ${hostPath} is outside ${scope} root ${base}`);
  }
  return `${scope === "project" ? IN_CONTAINER.scene : IN_CONTAINER.assets}/${toPosix(relRaw)}`;
}

/** Map a world.yaml `file:` path to its container mount path under /scene when inside worldFolder. */
export function mapContainerSceneFile(relOrAbsPath: string, worldFolder: string): string {
  const abs = path.isAbsolute(relOrAbsPath) ? path.resolve(relOrAbsPath) : path.resolve(worldFolder, relOrAbsPath);
  const rel = path.relative(path.resolve(worldFolder), abs);
  if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
    return `${IN_CONTAINER.scene}/${toPosix(rel)}`;
  }
  return relOrAbsPath;
}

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
