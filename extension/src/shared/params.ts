// What the things of world.yaml are given by: one table for each kind, which says of every key what it is called, its
// unit, its limits, and what it is when it is left out. world.yaml is read by these tables (src/world/read_params.ts),
// the World Editor makes its fields from them (src/webview/editor/fields.ts), and spec/world.schema.json is held against
// them (test/params.test.ts). A new kind of thing is a new table; what of it can be dragged is in handles.ts.

import { COLLISION_MODES, FOLLOW_OFFSET, VIEW_FOV, VIEW_MODES } from "./constants";
import { doorInRoom, firstJoint, gapAlong, openingAlong, openingInBox, pointAfter } from "./fresh";
import { THROUGH } from "./openings";
import type {
  AlongSpec,
  DoorSpec,
  FixedView,
  FollowView,
  GridSpec,
  Opening,
  Placed,
  RoadSpec,
  RoomSpec,
  Vec2,
  Vec3,
  WorldJoint,
  WorldObject,
} from "./types";

/** The limits of a number, or of each of several. */
export interface Limits {
  min?: number;
  /** It is more than this. */
  above?: number;
  max?: number;
  whole?: boolean;
}

/** An entry, or a part of one, as world.yaml has it. */
export type Entry = Readonly<Record<string, unknown>>;

interface Named {
  /** What the World Editor calls it. */
  label: string;
  /** It cannot be left out. */
  must?: boolean;
  /** Whether it says anything of such an entry; without this it always does. */
  when?: (of: Entry) => boolean;
  /** The World Editor has no field for it: something else there does the same. */
  aside?: boolean;
}
/** What the World Editor adds one more of with a click. */
interface Growing {
  fresh: (of: Entry) => unknown;
}
interface Measured extends Named, Limits {
  /** "m", "°", ... : of a joint's it depends on the joint. */
  unit?: string | ((of: Entry) => string);
  /** What one click on its field's arrow makes. */
  step?: number;
}
export type NumberRow = Measured & { is: "number"; dflt?: number };
/** Several numbers in a list, each with a name; `way`: they say a direction, so not all of them are 0. */
export type NumbersRow = Measured & { is: "numbers"; each: readonly string[]; dflt?: readonly number[]; way?: boolean };
export type FlagRow = Named & { is: "flag" };
/** What it is when it is left out: `dflt`, one of these, or `unset`, in words. */
export type ChoiceRow = Named & {
  is: "choice";
  of: readonly (string | boolean)[];
  dflt?: string;
  unset?: string;
};
export type TextRow = Named & { is: "text"; unset?: string };
/** `alpha`: a fourth number too, how solid it is; `none`: false stands for none at all; `unset`: what it is drawn in when
 * it is left out. */
export type ColorRow = Named & { is: "color"; alpha?: boolean; none?: boolean; unset?: Vec3 };
export type AssetRow = Named & { is: "asset" };
/** One of the world's robots, by its name. */
export type RobotRow = Named & { is: "robot" };
/** Any object, as what is repeated. */
export type ObjectRow = Named & { is: "object" };
/** `short`: a list of its numbers, or its one number, stands for it too. */
export type TableRow = Named & Partial<Growing> & { is: "table"; of: Table; short?: boolean };
/** Any number of the same; `one`: what one of them is called. */
export type ListRow = Named & Growing & { is: "list"; one: string; of: Row; least?: number; dflt?: readonly [] };
/** The same, each with a name of its own. */
export type MapRow = Named & Growing & { is: "map"; one: string; of: Table };

export type Row =
  | NumberRow
  | NumbersRow
  | FlagRow
  | ChoiceRow
  | TextRow
  | ColorRow
  | AssetRow
  | RobotRow
  | ObjectRow
  | TableRow
  | ListRow
  | MapRow;
export type Table = Readonly<Record<string, Row>>;
/** The table of T: a row for each of its keys. */
type TableOf<T> = { readonly [K in keyof Required<T>]: Row };

const XY = ["x", "y"];
const XYZ = ["x", "y", "z"];
const must = true;

const metre = (label: string, more: Partial<NumberRow> = {}): NumberRow => {
  return { is: "number", label, unit: "m", step: 0.1, ...more };
};
const metres = (label: string, each: readonly string[], more: Partial<NumbersRow> = {}): NumbersRow => {
  return { is: "numbers", label, each, unit: "m", step: 0.1, ...more };
};
const degrees = (label: string, more: Partial<NumberRow> = {}): NumberRow => {
  return { is: "number", label, unit: "°", step: 5, ...more };
};
const flag = (label: string): FlagRow => ({ is: "flag", label });
/** Whether a row is one for such an entry. */
export const applies = ({ when }: Row, of: Entry): boolean => when?.(of) ?? true;

// ------------------------------------------------------------------------------------------------- one object

/** The shapes that world.yaml has itself, by what they are given by, and a model of a library. */
export const SHAPES = {
  box: metres("Box size", XYZ, { above: 0 }),
  cylinder: {
    is: "table",
    label: "Cylinder",
    of: {
      radius: metre("Radius", { above: 0, step: 0.05, must }),
      height: metre("Height", { above: 0, step: 0.05, must }),
    },
    short: true,
  },
  sphere: {
    is: "table",
    label: "Sphere",
    of: { radius: metre("Radius", { above: 0, step: 0.05, must }) },
    short: true,
  },
  plane: metres("Plane size", XY, { above: 0 }),
  asset: { is: "asset", label: "Asset" },
} as const satisfies Table;

export const OPENING: TableOf<Opening> = {
  at: metres("Middle", ["along", "up"], { dflt: [0, 0] }),
  size: metres("Size", ["width", "height"], { above: 0, must }),
  through: { is: "choice", label: "Goes through along", of: THROUGH, unset: "thinnest" },
};
const openings = { is: "map", label: "Openings", one: "opening", of: OPENING } as const;

const byKind =
  (hinge: string, slide: string) =>
  (joint: Entry): string =>
    joint.type === "slide" ? slide : hinge;
const along = byKind("°", "m");

export const JOINT: TableOf<WorldJoint> = {
  type: { is: "choice", label: "Moves on a", of: ["hinge", "slide"], must },
  at: metres("Pivot", XYZ, { dflt: [0, 0, 0] }),
  axis: { is: "numbers", label: "Axis", each: XYZ, way: true, step: 1, dflt: [0, 0, 1] },
  range: { is: "numbers", label: "Range", each: ["lowest", "highest"], unit: along },
  start: { is: "number", label: "Starts at", unit: along, aside: true }, // it has a slider
  damping: { is: "number", label: "Damping", unit: byKind("N m s/rad", "N s/m"), min: 0, dflt: 1 },
  friction: { is: "number", label: "Friction", unit: byKind("N m", "N"), min: 0, dflt: 0 },
  stiffness: { is: "number", label: "Spring", unit: byKind("N m/rad", "N/m"), min: 0, dflt: 0 },
  rest: { is: "number", label: "Spring pulls to", unit: along, when: ({ stiffness }) => !!stiffness },
};

/** Which way something is turned. */
export const TURN = {
  yaw: degrees("Yaw", { dflt: 0 }),
  rotation: { is: "numbers", label: "Rotation", each: XYZ, unit: "°", step: 5 },
} as const satisfies Table;

/** What an object of any shape can say of itself. */
export const OBJECT = {
  ...TURN,
  scale: {
    is: "numbers",
    label: "Scale",
    each: XYZ,
    above: 0,
    step: 0.1,
    dflt: [1, 1, 1],
    // a shape is as large as its own numbers say, unless it has these too
    when: ({ box, cylinder, sphere, plane, scale }) => !!scale || !(box ?? cylinder ?? sphere ?? plane),
  },
  color: {
    is: "color",
    label: "Colour",
    alpha: true,
    when: ({ asset, file, color }) => !!color || !(asset ?? file), // a model keeps its own
  },
  collision: { is: "choice", label: "Collision", of: [...COLLISION_MODES, true, false] },
  static: { ...flag("Static"), when: ({ joint }) => !joint }, // on a joint it moves
  mass: { is: "number", label: "Mass", unit: "kg", above: 0, step: 0.5, when: (o) => !!o.joint || o.static === false },
  openings: { ...openings, when: ({ box }) => !!box, fresh: (o) => openingInBox(o as unknown as WorldObject) },
  joint: { is: "table", label: "Joint", of: JOINT, fresh: firstJoint },
} as const satisfies Table;

// ------------------------------------------------------------------------------------- many objects: the layout

const skip = { is: "list", label: "Left empty", one: "gap", of: metres("Gap", ["from", "to"]) } as const;
const asset: AssetRow = { is: "asset", label: "Asset" };
const object: ObjectRow = { is: "object", label: "Object" };

const ROAD: TableOf<RoadSpec> = {
  from: metres("From", XY, { must }),
  to: metres("To", XY, { must }),
  tile: { ...asset, label: "Tile", must },
  length: metre("Length of a tile", { min: 0.01 }),
  yaw: degrees("Turn of each", { dflt: 0 }),
  skip: { ...skip, fresh: (s) => gapAlong([s.from, s.to] as Vec2[], false, s.skip as Vec2[] | undefined) },
};

/** What is stretched fills its path from end to end: there is no first one, and none is turned by itself. */
const when = ({ stretch }: Entry): boolean => !stretch;
const alongOf = (s: Entry): AlongSpec => s as unknown as AlongSpec;
const ALONG: TableOf<AlongSpec> = {
  asset,
  path: {
    is: "list",
    label: "Path",
    one: "point",
    of: metres("Point", XY),
    least: 2,
    must,
    fresh: (s) => pointAfter(alongOf(s)),
  },
  closed: flag("Closed: back to the first point"),
  stretch: flag("Stretched from point to point"),
  every: metre("One every", { min: 0.01 }),
  start: metre("The first at", { min: 0, when }),
  count: { is: "number", label: "At most", min: 1, whole: true, step: 1, when },
  offset: metre("Left of the path by", { dflt: 0 }),
  both: flag("On the other side too"),
  yaw: degrees("Turn of each", { dflt: 0, when }),
  spin: degrees("Each turned further by", { dflt: 0, when }),
  skip: { ...skip, fresh: (s) => gapAlong(alongOf(s).path, alongOf(s).closed, alongOf(s).skip) },
  openings: {
    ...openings,
    when: (s) => !!s.stretch && !!alongOf(s).object?.box,
    fresh: (s) => openingAlong(alongOf(s)),
  },
  object,
};

const GRID: TableOf<GridSpec> = {
  asset,
  origin: metres("The first at", XY, { dflt: [0, 0] }),
  count: { is: "numbers", label: "How many", each: XY, min: 1, whole: true, step: 1, must },
  step: metres("From one to the next", XY, { must }),
  yaw: degrees("Turn of each", { dflt: 0 }),
  object,
};

const DOOR: TableOf<DoorSpec> = {
  wall: { is: "choice", label: "Wall", of: ["n", "s", "e", "w"], must },
  at: metre("Middle", { dflt: 0 }),
  width: metre("Width", { min: 0.1, dflt: 0.9 }),
  height: metre("Height", { min: 0.1, dflt: 2.1 }),
};

const ROOM = {
  size: metres("Inside size", XY, { above: 0, must }),
  height: metre("Height", { min: 0.1, dflt: 2.5 }),
  wall: metre("Thickness of the walls", { min: 0.01, step: 0.05, dflt: 0.1 }),
  at: metres("Middle", XY, { dflt: [0, 0], aside: true }), // the entry has a position and a yaw itself
  yaw: degrees("Turn", { dflt: 0, aside: true }),
  color: { is: "color", label: "Walls", unset: [0.92, 0.9, 0.86] },
  floor: { is: "color", label: "Floor", none: true, unset: [0.72, 0.56, 0.4] },
  doors: {
    is: "list",
    label: "Doors",
    one: "door",
    of: { is: "table", label: "Door", of: DOOR },
    dflt: [],
    fresh: (s) => doorInRoom(s as unknown as RoomSpec),
  },
} as const satisfies TableOf<RoomSpec>;

/** What a layout entry can be. */
export const LAYOUT = { road: ROAD, along: ALONG, room: ROOM, grid: GRID } as const satisfies Record<string, Table>;
export type LayoutKind = keyof typeof LAYOUT;
export const LAYOUT_KINDS = Object.keys(LAYOUT) as LayoutKind[];

// ------------------------------------------------------------------------------------------------------- views

const seen = {
  look_at: metres("Looks at", XYZ, { dflt: [0, 0, 0] }),
  fov: { is: "number", label: "Field of view", unit: "°", min: 1, max: 170, step: 5, dflt: VIEW_FOV },
  up: { is: "numbers", label: "Up in its picture", each: XYZ, way: true, aside: true }, // an angle says it (Direction)
} as const satisfies Table;

const FIXED: TableOf<Omit<FixedView, keyof Placed | "frame">> = {
  position: metres("Position", XYZ, { must }),
  ...seen,
  free: flag("Free: the mouse moves it in its panel"),
};

const FOLLOWING: TableOf<Omit<FollowView, keyof Placed>> = {
  follow: { is: "robot", label: "Follows", must, aside: true }, // what it goes with is chosen as a parent is
  offset: metres("Position", XYZ, { dflt: FOLLOW_OFFSET }),
  ...seen,
  mode: { is: "choice", label: "Turns with the robot", of: VIEW_MODES, dflt: "yaw" },
  smooth: { is: "number", label: "Comes after it by", unit: "s", min: 0, step: 0.1, dflt: 0 },
  link: { is: "text", label: "On its link", unset: "its base" },
};

/** What a view can be, by the key that says so. */
export const VIEW = { position: FIXED, follow: FOLLOWING } as const satisfies Record<string, Table>;
export type ViewKind = keyof typeof VIEW;
export const VIEW_KINDS = Object.keys(VIEW) as ViewKind[];
