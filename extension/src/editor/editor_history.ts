// Bounded Undo/Redo history stack for World Editor scene mutations (zero vscode dependencies).

import { type LayoutEntry, type WorldObject, type WorldRobot } from "../shared/types";

export interface EditorSceneState {
  objects: Record<string, WorldObject>;
  robots: Record<string, WorldRobot>;
  /** world.yaml's layout: entries (the array tool writes one); left alone when absent. */
  layout?: Record<string, LayoutEntry>;
}

/** Bounded Undo/Redo history stack for World Editor scene mutations. */
export class EditorHistory {
  private readonly past: EditorSceneState[] = [];
  private readonly future: EditorSceneState[] = [];

  constructor(private readonly maxEntries = 50) {}

  get canUndo(): boolean {
    return this.past.length > 0;
  }

  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Records the state BEFORE a mutation occurs and clears the redo stack. */
  record(before: EditorSceneState): void {
    this.past.push(structuredClone(before));
    if (this.past.length > this.maxEntries) this.past.shift();
    this.future.length = 0;
  }

  undo(current: EditorSceneState): EditorSceneState | undefined {
    const prev = this.past.pop();
    if (!prev) return undefined;
    this.future.push(structuredClone(current));
    return structuredClone(prev);
  }

  redo(current: EditorSceneState): EditorSceneState | undefined {
    const next = this.future.pop();
    if (!next) return undefined;
    this.past.push(structuredClone(current));
    return structuredClone(next);
  }

  clear(): void {
    this.past.length = 0;
    this.future.length = 0;
  }
}
