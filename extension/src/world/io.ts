// world.yaml filesystem discovery, loading, default template generation, and comment-preserving entry updates.

import * as fs from "node:fs";
import * as path from "node:path";
import { type Document, isMap, parse, parseDocument, YAMLMap } from "yaml";
import { GEO_ORIGIN, WORLD_FILE } from "../shared/constants";
import { WorldError } from "../shared/errors";
import { errorMessage } from "../shared/format";
import {
  type LayoutEntry,
  type Vec3,
  type World,
  type WorldLibraryDecl,
  type WorldObject,
  type WorldRobot,
  type WorldView,
} from "../shared/types";
import { checkWorld } from "./schema";

export function loadWorld(file: string): World {
  let d: unknown;
  try {
    d = parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new WorldError(`${file}: ${errorMessage(e)}`);
  }
  return checkWorld(d, file);
}

/** Which world a window has: the world.yaml at the root of its folders. */
export function locateWorld(
  folders: string[],
  chosen?: string,
): { file?: string; candidates: string[]; problem?: string } {
  const candidates = folders.map((f) => path.join(f, WORLD_FILE)).filter((f) => fs.existsSync(f));
  if (chosen && candidates.includes(chosen)) return { file: chosen, candidates };
  if (candidates.length === 1) return { file: candidates[0], candidates };
  if (!folders.length) {
    return {
      candidates,
      problem: "no folder is open: a world is a folder with world.yaml at its root (open it, or create one)",
    };
  }
  if (!candidates.length) {
    return {
      candidates,
      problem: `no world.yaml in ${folders.join(", ")}: create a default world here, or open the folder of one`,
    };
  }
  return { candidates, problem: `several folders have a world.yaml (${candidates.join(", ")}): pick one` };
}

/** A new world.yaml, every key written out with its default. */
export function defaultWorldText(name: string): string {
  return `# fw sim world (fw_world: 1): what fw_sim builds in the simulator. Edit it while the world is stopped or paused;
# editing while it runs automatically pauses with a warning. Robots come from the robots root (~/.local/share/fw/assets/robots),
# by their robot.yaml's name: import them from the Robots view, which writes them here.
fw_world: 1
name: ${name}
physics_dt: 0.002           # s, one physics step (fw's shortest period must not be shorter)
geo_origin: { lat: ${GEO_ORIGIN.lat}, lon: ${GEO_ORIGIN.lon}, alt: ${GEO_ORIGIN.alt} }   # where the world's (0, 0, 0) is on Earth (gps)
ground: true                # a ground plane at z = 0
light: 1000                 # the dome light's intensity
objects:                    # primitives (box/cylinder/sphere/plane), asset: "<lib>/<id>", file: "./...", or group:
robots:                     # <instance>: { robot: <robot.yaml's name>, position: [x, y, z], yaw: <degrees> }
views:                      # spectator cameras (the Views panel); they change at once, running or not:
                            #   <name>: { position: [x, y, z], look_at: [x, y, z] }  fixed, in the world
                            #     free: true too: the view's panel moves it with the mouse (drag: orbit, right or
                            #     Shift drag: pan, wheel: zoom, double-click: back here); not written back here
                            #   <name>: { follow: <instance>, mode: yaw, offset: [-3, 0, 1.5], look_at: [0, 0, 0], smooth: 0.3 }
                            #     following a robot (mode: yaw level, full rides along, world position only; offset and
                            #     look_at in its frame; smooth in s); fov: <horizontal degrees> on either (70)
  overview: { position: [-4, -4, 3], look_at: [0, 0, 0.5] }
`;
}

/** WorldObject shape as serialized to world.yaml (allows 2D [x, y] position when height is automatic). */
export type YamlWorldObject = Omit<WorldObject, "position" | "autoZ" | "group"> & {
  position: Vec3 | [number, number];
  group?: Record<string, YamlWorldObject>;
};

/** An object as world.yaml writes it: an automatic height back to [x, y] (and nested groups the same). */
export function forYaml(o: WorldObject): YamlWorldObject {
  const { autoZ, group, ...rest } = o;
  const out: YamlWorldObject = {
    ...rest,
    position: autoZ || o.on ? [o.position[0], o.position[1]] : o.position, // its height is worked out
  };
  if (group) out.group = Object.fromEntries(Object.entries(group).map(([k, c]) => [k, forYaml(c)]));
  return out;
}

function section(doc: Document, key: string): YAMLMap {
  let m = doc.get(key);
  if (!isMap(m)) {
    m = new YAMLMap();
    doc.set(key, m); // an empty `robots:` (null) becomes a block map; its comment stays on the key
  }
  return m as YAMLMap;
}

/** Writes one entry of `robots`, `objects`, `views`, `libraries` or `layout` (undefined: removes it), keeping
 * comments. */
export function setEntry(
  file: string,
  key: "robots" | "objects" | "views" | "libraries" | "layout",
  name: string,
  entry: WorldRobot | WorldObject | WorldView | WorldLibraryDecl | LayoutEntry | undefined,
): void {
  const doc = parseDocument(fs.readFileSync(file, "utf8"));
  if (doc.errors.length) throw new WorldError(`${file}: ${doc.errors[0].message}`);
  const m = section(doc, key);
  if (entry === undefined) {
    m.delete(name);
  } else {
    const serialized = key === "objects" ? forYaml(entry as WorldObject) : entry;
    const node = doc.createNode(serialized);
    node.flow = true;
    m.set(name, node);
  }
  checkWorld(doc.toJS(), file); // never writes a world it would refuse
  fs.writeFileSync(file, doc.toString({ lineWidth: 0 })); // an entry on one line, however long
}
