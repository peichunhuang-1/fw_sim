// Sidebar section metadata definitions (descriptions, warnings, errors, and empty-state notes).

import type * as vscode from "vscode";
import * as path from "node:path";
import { robotsDir } from "../assets_dir";
import { effectiveAssetsRoot } from "../assets/store";
import { readConfig } from "../config";
import { count } from "../shared/format";
import { type ThingKind, type ThingRef } from "../shared/webview_protocol";
import { missingText } from "../world_client";
import { type WorldController } from "../world_controller";

/** One section's own provider: the seven of them are synchronous ReactiveTreeProviders. */
export interface SectionProvider {
  readonly onDidChangeTreeData: vscode.Event<void>;
  getChildren(e?: vscode.TreeItem): vscode.TreeItem[];
}

export type SectionKey = "world" | "objects" | "assets" | "instances" | "views" | "launches" | "repos";
export type NoteLevel = "error" | "warning" | "info";

/** Something a section has to say: a short line, and more on it (one line each). */
export interface Note {
  level: NoteLevel;
  text: string;
  detail?: string;
}

export interface SectionSpec {
  key: SectionKey;
  label: string;
  icon: string;
  expanded: boolean;
  provider: SectionProvider;
  /** The short count/status next to the section title, from its top-level items. */
  describe: (children: vscode.TreeItem[]) => string;
  /** What the user should know about this section: errors, warnings, or why it is empty. */
  notes: (children: vscode.TreeItem[]) => Note[];
}

/** How many there are, if any. */
const some = (n: number, one: string, many?: string): string => (n ? count(n, one, many) : "");

/** How many of a kind there are in a tree of items, however deep. */
const thingsIn = (items: vscode.TreeItem[], kind: ThingKind): number =>
  items.reduce((n, i) => {
    const { ref, children = [] } = i as { ref?: ThingRef; children?: vscode.TreeItem[] };
    return n + (ref?.kind === kind ? 1 : 0) + thingsIn(children, kind);
  }, 0);

function worldNotes(ctl: WorldController): Note[] {
  const s = ctl.state;
  const out: Note[] = [];
  if (s.phase === "failed") {
    out.push({ level: "error", text: "The world failed", detail: s.detail ?? "The world's log says why." });
  } else if (s.phase === "elsewhere") {
    out.push({
      level: "warning",
      text: "Another folder's world is running",
      detail: `${s.detail}\nStop it in the World section.`,
    });
  } else if (s.phase === "no-image") {
    out.push({
      level: "warning",
      text: "The simulator environment is not ready",
      detail: s.detail ?? "Install or pull it before starting the world.",
    });
  } else if (s.detail) {
    out.push({ level: "info", text: s.detail });
  }
  if (!s.worldFile) {
    out.push({
      level: "info",
      text: "No world in this window yet",
      detail: [s.worldProblem, "A world is a folder with world.yaml at its root."].filter(Boolean).join("\n"),
    });
  }
  if (s.worldChanged) {
    out.push({
      level: "info",
      text: "world.yaml changed",
      detail: "The change applies when you pause the world.",
    });
  }
  return out;
}

function assetNotes(items: vscode.TreeItem[]): Note[] {
  const out: Note[] = [];
  const missing = items.find((i) => i.contextValue === "fwSim.missingLibraries");
  if (missing) {
    out.push({
      level: "warning",
      text: String(missing.label),
      detail: `world.yaml uses ${String(missing.description)}, not installed.`,
    });
  }
  if (!items.some((i) => i.contextValue?.startsWith("fwSim.scope."))) {
    const globalDir = effectiveAssetsRoot(readConfig().assetsRoot);
    out.push({
      level: "info",
      text: "No asset library installed yet",
      detail: `Project scope: <world>/libraries\nGlobal scope: ${globalDir}`,
    });
  }
  return out;
}

function instanceNotes(ctl: WorldController, items: vscode.TreeItem[]): Note[] {
  const out: Note[] = [];
  for (const i of items) {
    if (i.contextValue === "fwSim.instance.foreign") {
      out.push({
        level: "warning",
        text: `${String(i.label)}: placed by someone else`,
        detail: "Not in world.yaml, so it is gone after the world restarts.\nKeep or remove it on its row.",
      });
    } else if (i.contextValue === "fwSim.instance.saved" && ctl.state.phase === "running") {
      out.push({
        level: "warning",
        text: `${String(i.label)}: not in the world`,
        detail: "Placing it failed; the world's log says why.",
      });
    }
  }
  if (!items.length) {
    out.push({
      level: "info",
      text: "No robot imported yet",
      detail: "A robot is a folder with robot.yaml at its root.",
    });
  }
  return out;
}

function launchNotes(ctl: WorldController): Note[] {
  const { launches, refused } = ctl.state.participants;
  const out: Note[] = refused.map((r) => ({
    level: "error" as const,
    text: `${r.launch}/${r.box}: refused`,
    detail: r.problems.join("\n"),
  }));
  for (const l of launches) {
    if (l.missing.length) {
      out.push({
        level: l.left?.length ? "warning" : "info",
        text: l.left?.length
          ? `launch ${l.launch}: ${l.left.join(", ")} ended`
          : `launch ${l.launch}: waiting for ${count(l.missing.length, "box", "boxes")}`,
        detail: missingText(l),
      });
    }
  }
  if (!launches.length && !refused.length) {
    out.push({
      level: "info",
      text: "No fw launch has connected",
      detail: "Launch a graph with --target sim; its boxes appear here when they say hello.",
    });
  }
  return out;
}

function repoNotes(p: SectionProvider, items: vscode.TreeItem[]): Note[] {
  const out: Note[] = [];
  const tools = (p as { toolsProblem?: string }).toolsProblem;
  if (tools) out.push({ level: "warning", text: "git or Git LFS is missing", detail: tools });
  const repos = items.flatMap((g) => (g as { children?: vscode.TreeItem[] }).children ?? []);
  for (const r of repos) {
    const problem = (r as { repo?: { problem?: string } }).repo?.problem;
    if (problem) out.push({ level: "warning", text: `${String(r.label)}: not valid`, detail: problem });
  }
  if (!repos.length) {
    out.push({
      level: "info",
      text: "No shared robot or world yet",
      detail:
        `They live in ${path.dirname(robotsDir())}, each its own git repository, mounted at /robots in the world ` +
        "and in fw's dev container.\nClone, import or create one with the buttons on Robots and Worlds.",
    });
  }
  return out;
}

export function buildSectionSpecs(ctl: WorldController, p: Record<SectionKey, SectionProvider>): SectionSpec[] {
  const found = () => !!ctl.state.worldFile;
  return [
    {
      key: "world",
      label: "World",
      icon: "globe",
      expanded: true,
      provider: p.world,
      describe: (c) => String(c[0]?.description ?? ""),
      notes: () => worldNotes(ctl),
    },
    {
      key: "objects",
      label: "Objects",
      icon: "symbol-struct",
      expanded: false,
      provider: p.objects,
      describe: (c) =>
        [some(thingsIn(c, "object"), "object"), some(thingsIn(c, "layout"), "layout entry", "layout entries")]
          .filter(Boolean)
          .join(" · "),
      notes: (c) =>
        found() && !c.length
          ? [{ level: "info", text: "No objects in world.yaml yet", detail: "Place one, or open the World Editor." }]
          : [],
    },
    {
      key: "assets",
      label: "Asset Libraries",
      icon: "library",
      expanded: false,
      provider: p.assets,
      describe: (c) =>
        some(
          c
            .filter((i) => i.contextValue?.startsWith("fwSim.scope."))
            .reduce((n, i) => n + ((i as { children?: unknown[] }).children?.length ?? 0), 0),
          "library",
          "libraries",
        ),
      notes: assetNotes,
    },
    {
      key: "instances",
      label: "Robots",
      icon: "robot",
      expanded: true,
      provider: p.instances,
      describe: (c) => some(c.length, "robot"),
      notes: (c) => instanceNotes(ctl, c),
    },
    {
      key: "views",
      label: "Views",
      icon: "device-camera-video",
      expanded: true,
      provider: p.views,
      describe: (c) => some(c.length, "view"),
      notes: (c) =>
        found() && !c.length
          ? [
              {
                level: "info",
                text: "No view yet",
                detail:
                  "A view is a spectator camera of world.yaml's (fixed, or following a robot), or a robot's camera.\n" +
                  "It is rendered only while its panel shows it.",
              },
            ]
          : [],
    },
    {
      key: "repos",
      label: "Shared robots & worlds",
      icon: "repo",
      expanded: false,
      provider: p.repos,
      describe: (c) =>
        some(
          c.reduce((n, g) => n + ((g as { children?: unknown[] }).children?.length ?? 0), 0),
          "repository",
          "repositories",
        ),
      notes: (c) => repoNotes(p.repos, c),
    },
    {
      key: "launches",
      label: "fw launches",
      icon: "rocket",
      expanded: true,
      provider: p.launches,
      describe: () => some(ctl.state.participants.launches.length, "launch", "launches"),
      notes: () => launchNotes(ctl),
    },
  ];
}
