// The world templates shipped with the authoring tools (world/fw_world/authoring/templates): listed and copied
// without Python (fw-sim world new does the same).

import * as fs from "node:fs";
import * as path from "node:path";
import { WORLD_FILE } from "../shared/constants";

/** The world templates shipped with the authoring tools (fw_world/authoring/templates/<name>/world.yaml). */
export function worldTemplates(worldDir: string): Array<{ name: string; description: string; dir: string }> {
  const root = path.join(worldDir, "fw_world", "authoring", "templates");
  if (!fs.existsSync(root)) return [];
  return fs
    .readdirSync(root)
    .filter((n) => n !== "empty" && fs.existsSync(path.join(root, n, WORLD_FILE)))
    .sort()
    .map((name) => ({
      name,
      dir: path.join(root, name),
      description: templateDescription(path.join(root, name, WORLD_FILE)),
    }));
}

/** A template's description: the first comment paragraph after the standard header of its world.yaml. */
export function templateDescription(file: string): string {
  const para: string[] = [];
  let started = false;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.startsWith("#")) break;
    const text = line.replace(/^#\s?/, "").trim();
    if (!text) {
      if (started && para.length) break;
      started = true;
    } else if (started) para.push(text);
  }
  return para.join(" ");
}

/** Copies a template's files into folder (keeping what is there) and names the world. */
export function copyTemplate(templateDir: string, folder: string, name: string): void {
  fs.cpSync(templateDir, folder, { recursive: true, force: false, errorOnExist: false });
  const file = path.join(folder, WORLD_FILE);
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^name: .*$/m, `name: ${name}`));
}
