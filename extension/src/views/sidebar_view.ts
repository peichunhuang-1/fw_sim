// The one tree of the fw sim view container: World, Objects, Asset Libraries, Robots, Views, Shared robots & worlds and
// fw launches as its top-level sections. One tree, so the sidebar has one scrollbar and a section
// opens in place, where separate views would split the height and each scroll on their own.
// Each section's content still comes from its own provider (world_view.ts, objects_view.ts, …).
//
// A section's header keeps what you do apart from what it tells you: actions are its inline buttons
// (package.json), and its notes (nothing yet, a warning, an error) are text, in the header's hover.
// Warnings and errors also put a coloured count at the header's right end (a decoration, not a button)
// and in the activity bar's badge; an info note is only in the hover.

import * as vscode from "vscode";
import { errorMessage } from "../shared/format";
import { type WorldController } from "../world_controller";
import {
  buildSectionSpecs,
  count,
  type Note,
  type NoteLevel,
  type SectionKey,
  type SectionProvider,
  type SectionSpec,
} from "./sidebar_sections";

/** What a section shows now, worked out once per change of its provider. */
interface Content {
  kids: vscode.TreeItem[];
  notes: Note[];
  description: string;
  signature: string;
}

const RANK: Record<NoteLevel, number> = { error: 0, warning: 1, info: 2 };
const SCHEME = "fwsim-section";

export class SectionItem extends vscode.TreeItem {
  readonly resourceUri: vscode.Uri;

  constructor(readonly spec: SectionSpec) {
    super(spec.label);
    this.id = `fwSim.section.${spec.key}`;
    this.contextValue = `fwSim.section.${spec.key}`;
    this.iconPath = new vscode.ThemeIcon(spec.icon);
    // the decoration (the warning / error count) is looked up by this
    this.resourceUri = vscode.Uri.from({ scheme: SCHEME, path: `/${spec.key}` });
  }
}

const md = (s: string) => s.replace(/[\\`*_{}[\]<>()#+!|]/g, "\\$&");

export class SidebarView implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.FileDecorationProvider {
  private readonly changed = new vscode.EventEmitter<vscode.TreeItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly decorations = new vscode.EventEmitter<vscode.Uri[]>();
  readonly onDidChangeFileDecorations = this.decorations.event;
  /** The warnings and errors of all sections changed: the activity bar's badge. */
  private readonly problems = new vscode.EventEmitter<number>();
  readonly onDidChangeProblems = this.problems.event;
  readonly sections: SectionItem[];
  /** Which section an item a provider returned belongs to, to ask that provider for its children. */
  private readonly owner = new WeakMap<vscode.TreeItem, SectionItem>();
  private readonly content = new Map<SectionItem, Content>();
  private readonly dirty = new Set<SectionItem>();
  private readonly disposables: vscode.Disposable[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private computing = false;

  constructor(ctl: WorldController, p: Record<SectionKey, SectionProvider>) {
    this.sections = buildSectionSpecs(ctl, p).map((s) => new SectionItem(s));
    // The world's tick comes every second, paused too, and every provider fires on it. A refresh shows the view's
    // progress line, so a section is refreshed only when what it shows changed.
    // Worked out after the change, not inside it: listing a section may itself change the world's state, which
    // would ask for the section again from within (and changes come in bursts: one update for each burst).
    for (const section of this.sections) {
      this.disposables.push(
        section.spec.provider.onDidChangeTreeData(() => {
          if (this.computing) return; // a change the listing itself made: what is listed is already the new state
          this.dirty.add(section);
          this.timer ??= setTimeout(() => this.update(), 50);
        }),
      );
    }
  }

  private update(): void {
    this.timer = undefined;
    const dirty = [...this.dirty];
    this.dirty.clear();
    let all = false;
    const changed: SectionItem[] = [];
    for (const section of dirty) {
      const was = this.content.get(section);
      const now = this.compute(section);
      if (now.signature === was?.signature) continue;
      this.content.set(section, now);
      this.paint(section);
      changed.push(section);
      // a section that gains or loses its children changes its twistie, which only its parent's refresh redraws
      if (!was || !was.kids.length !== !now.kids.length) all = true;
    }
    if (!changed.length) return;
    if (all) this.changed.fire(undefined);
    else for (const s of changed) this.changed.fire(s);
    this.decorations.fire(changed.map((s) => s.resourceUri));
    this.problems.fire(this.problemCount());
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
    this.changed.dispose();
    this.decorations.dispose();
    this.problems.dispose();
  }

  section(key: SectionKey): SectionItem {
    const found = this.sections.find((s) => s.spec.key === key);
    if (!found) throw new Error(`unknown sidebar section: ${key}`);
    return found;
  }

  /** The warnings and errors of all sections (the activity bar's badge). */
  problemCount(): number {
    return this.sections.reduce((n, s) => n + this.get(s).notes.filter((x) => x.level !== "info").length, 0);
  }

  notes(key: SectionKey): Note[] {
    return this.get(this.section(key)).notes;
  }

  private get(section: SectionItem): Content {
    let c = this.content.get(section);
    if (!c) {
      c = this.compute(section);
      this.content.set(section, c);
      this.paint(section);
    }
    return c;
  }

  private compute(section: SectionItem): Content {
    const { spec } = section;
    let kids: vscode.TreeItem[];
    let notes: Note[];
    this.computing = true;
    try {
      kids = spec.provider.getChildren();
      notes = spec.notes(kids);
    } catch (e) {
      kids = [];
      notes = [{ level: "error", text: "Could not list this section", detail: errorMessage(e) }];
    } finally {
      this.computing = false;
    }
    notes.sort((a, b) => RANK[a.level] - RANK[b.level]);
    const description = spec.describe(kids);
    // what the section shows, its header and every item under it, as one string
    const parts: string[] = [description, JSON.stringify(notes)];
    const walk = (items: vscode.TreeItem[], depth: number) => {
      for (const i of items) {
        const icon = i.iconPath instanceof vscode.ThemeIcon ? i.iconPath.id : "";
        const tip = typeof i.tooltip === "string" ? i.tooltip : "";
        parts.push(
          JSON.stringify([
            depth,
            i.label,
            i.description,
            icon,
            i.contextValue,
            tip,
            i.collapsibleState,
            i.command,
            i.checkboxState,
          ]),
        );
        if (i.collapsibleState) walk(spec.provider.getChildren(i), depth + 1);
      }
    };
    walk(kids, 0);
    return { kids, notes, description, signature: parts.join("\n") };
  }

  /** The header from the section's content: its description, whether it opens, and its hover. */
  private paint(section: SectionItem): void {
    const { spec } = section;
    const entry = this.content.get(section);
    if (!entry) return;
    const { kids, notes, description } = entry;
    section.description = description || undefined;
    section.collapsibleState = !kids.length
      ? vscode.TreeItemCollapsibleState.None
      : spec.expanded
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.Collapsed;
    if (!notes.length) {
      section.tooltip = undefined;
      return;
    }
    // text only, no links: what to do is the header's buttons
    const blocks = notes.map((n) =>
      [
        `$(${n.level}) **${md(n.text)}**`,
        ...(n.detail?.split("\n").map((d) => `&nbsp;&nbsp;&nbsp;&nbsp;${md(d)}`) ?? []),
      ].join("  \n"),
    );
    section.tooltip = new vscode.MarkdownString(blocks.join("\n\n"), true);
  }

  getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    if (element instanceof SectionItem) this.get(element);
    return element;
  }

  getChildren(element?: vscode.TreeItem): vscode.TreeItem[] {
    if (!element) return this.sections;
    const section = element instanceof SectionItem ? element : this.owner.get(element);
    if (!section) return [];
    const kids = element instanceof SectionItem ? this.get(section).kids : section.spec.provider.getChildren(element);
    for (const k of kids) this.owner.set(k, section);
    return kids;
  }

  /** The header's count of warnings and errors, coloured as the worst of them; info notes have none. */
  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== SCHEME) return undefined;
    const section = this.sections.find((s) => s.resourceUri?.path === uri.path);
    if (!section) return undefined;
    const shown = this.get(section).notes.filter((n) => n.level !== "info");
    if (!shown.length) return undefined;
    const worst = shown[0].level;
    const d = new vscode.FileDecoration(
      shown.length > 9 ? "9+" : String(shown.length),
      count(shown.length, worst),
      new vscode.ThemeColor(worst === "error" ? "list.errorForeground" : "list.warningForeground"),
    );
    return d;
  }
}
