// world.yaml filesystem discovery, loading, default template generation, and comment-preserving entry updates.

import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  type Document,
  isCollection,
  isMap,
  isNode,
  isScalar,
  type Node,
  type Pair,
  parse,
  parseDocument,
  visit,
  YAMLMap,
  type YAMLSeq,
} from "yaml";
import { GEO_ORIGIN, WORLD_FILE } from "../shared/constants";
import { WorldError } from "../shared/errors";
import { errorMessage } from "../shared/format";
import {
  type LayoutEntry,
  type LayoutItem,
  type Vec3,
  type World,
  type WorldLibraryDecl,
  type WorldObject,
  type WorldRobot,
  type WorldView,
} from "../shared/types";
import { checkWorld } from "./schema";

export function loadWorld(file: string): World {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (e) {
    throw new WorldError(`${file}: ${errorMessage(e)}`);
  }
  return parseWorld(text, file);
}

/** The world that a world.yaml of this text at `file` is. */
export function parseWorld(text: string, file: string): World {
  let d: unknown;
  try {
    d = parse(text);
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
                            #   <name>: { position: [x, y, z], look_at: [x, y, z] }  fixed, in the world, or on parent: <object>
                            #     free: true too: the view's panel moves it with the mouse (drag: orbit, right or
                            #     Shift drag: pan, wheel: zoom, double-click: back here, Save view: written here)
                            #   <name>: { follow: <instance>, mode: yaw, offset: [-3, 0, 1.5], look_at: [0, 0, 0], smooth: 0.3 }
                            #     following a robot (mode: yaw level, full rides along, world position only; offset and
                            #     look_at in its frame; smooth in s)
                            #   on either: fov: <horizontal degrees> (70), up: [x, y, z] (what is up in its picture: z)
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

/** The same for a layout entry: where all of it is, and what stands at its spots. */
export function layoutForYaml({ autoZ, ...e }: LayoutEntry): Record<string, unknown> {
  const item = (spec: LayoutItem) => ({ ...spec, ...(spec.object ? { object: forYaml(spec.object) } : {}) });
  return {
    ...e,
    ...("along" in e ? { along: item(e.along) } : "grid" in e ? { grid: item(e.grid) } : {}),
    ...(autoZ && e.position ? { position: e.position.slice(0, 2) } : {}),
  };
}

/** The document with { a: 1 } and [1, 2, 3], as world.yaml is written by hand, and an entry on one line, however long.
 * (The yaml package pads both or neither, so that one edit would change every list of the file.) */
function handwritten(doc: Document): string {
  const pad = (flowCollectionPadding: string) => (_key: unknown, node: YAMLMap | YAMLSeq) => {
    const { toString } = node;
    node.toString = (ctx, ...rest) => toString.call(node, ctx && { ...ctx, flowCollectionPadding }, ...rest);
  };
  visit(doc, { Map: pad(" "), Seq: pad("") });
  return doc.toString({ lineWidth: 0 });
}

const DISK_ERRORS = ["ENOSPC", "EDQUOT", "EFBIG", "EIO"]; // full, over a quota or a limit, broken

/** Puts `text` in the place of what world.yaml says, whole or not at all: a full disk or a crash halfway leaves what was
 * there. Another user's file is written over instead, as a new one would no longer be theirs. */
export function writeWorldFile(file: string, text: string): void {
  const real = fs.realpathSync(file); // a link stays one
  fs.accessSync(real, fs.constants.W_OK); // a file that is only to be read could be replaced all the same
  const was = fs.statSync(real);
  if (was.uid === process.getuid?.()) {
    const beside = `${real}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(beside, text, { flush: true });
      fs.chmodSync(beside, was.mode);
      fs.chownSync(beside, was.uid, was.gid);
      fs.renameSync(beside, real);
      return;
    } catch (e) {
      fs.rmSync(beside, { force: true });
      if (DISK_ERRORS.includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
      // else the folder takes no new file, or none can take this one's place: it is a mount of its own
    }
  }
  fs.writeFileSync(real, text);
}

/** Edits world.yaml, keeping its comments and all that the edit leaves alone; one that changes nothing writes
 * nothing. */
export function editWorldFile(file: string, edit: (doc: Document) => void): World {
  const text = fs.readFileSync(file, "utf8");
  const doc = parseDocument(text);
  if (doc.errors.length) throw new WorldError(`${file}: ${doc.errors[0].message}`);
  const before = doc.toJS() as unknown;
  edit(doc);
  const after = doc.toJS() as unknown;
  const world = checkWorld(after, file); // never writes a world it would refuse
  if (!isDeepStrictEqual(after, before)) writeWorldFile(file, handwritten(doc));
  return world;
}

function section(doc: Document, key: string): YAMLMap {
  let m = doc.get(key);
  if (!isMap(m)) {
    m = new YAMLMap();
    doc.set(key, m); // an empty `robots:` (null) becomes a block map; its comment stays on the key
  }
  return m as YAMLMap;
}

type Entries = Record<string, unknown>;
const isEntries = (v: unknown): v is Entries => typeof v === "object" && v !== null && !Array.isArray(v);

/** Writes to a section what differs between `before` and `after`: an entry that is the same stays as it is written, and
 * so does every key of one that is not. What is only called otherwise stays in its place, and what is new gets the one
 * that it has in `after`. */
export function changeSection(
  doc: Document,
  key: "robots" | "objects" | "layout" | "views",
  before: Entries,
  after: Entries,
): void {
  const named = (all: Entries) => Object.keys(all).filter((k) => all[k] !== undefined);
  const nameOf = ({ key }: Pair) => (isScalar(key) ? key.value : key) as string;
  const put = (map: YAMLMap, before: Entries, next: Entries) => {
    const [names, now] = [named(before), named(next)];
    const was = { ...before };
    names.forEach((k, i) => {
      if (next[k] !== undefined) return;
      const other = names.length === now.length && !names.includes(now[i]) ? now[i] : undefined;
      const pair = map.items.find((it) => nameOf(it) === k);
      if (!pair || !other) return void map.delete(k);
      pair.key = doc.createNode(other);
      was[other] = was[k];
    });
    for (const [i, k] of now.entries()) {
      const value = next[k];
      if (isDeepStrictEqual(was[k], value)) continue;
      const written = map.get(k, true);
      if (isMap(written) && isEntries(was[k]) && isEntries(value)) {
        put(written, was[k], value);
        continue;
      }
      const node = doc.createNode(value) as Node;
      if (isCollection(node)) node.flow = true;
      if (isNode(written)) node.comment = written.comment;
      const after = map.items.findIndex((it) => now.indexOf(nameOf(it)) > i);
      if (map.has(k) || after < 0) map.set(k, node);
      else map.items.splice(after, 0, doc.createPair(k, node));
    }
  };
  if (Object.keys(before).length || Object.keys(after).length) put(section(doc, key), before, after);
}

/** Writes one entry of `robots`, `objects`, `views`, `libraries` or `layout` (undefined: removes it), keeping
 * comments. */
export function setEntry(
  file: string,
  key: "robots" | "objects" | "views" | "libraries" | "layout",
  name: string,
  entry: WorldRobot | WorldObject | WorldView | WorldLibraryDecl | LayoutEntry | undefined,
): void {
  editWorldFile(file, (doc) => {
    const m = section(doc, key);
    if (entry === undefined) {
      m.delete(name);
      return;
    }
    const written =
      key === "objects"
        ? forYaml(entry as WorldObject)
        : key === "layout"
          ? layoutForYaml(entry as LayoutEntry)
          : entry;
    const node = doc.createNode(written);
    node.flow = true;
    m.set(name, node);
  });
}
