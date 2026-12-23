// The World Editor's undo and redo: its edits of one world.yaml, one by one (zero vscode dependencies).

/** One edit: world.yaml before it and after. */
export interface EditorStep {
  before: string;
  after: string;
}

export class EditorHistory {
  private readonly past: EditorStep[] = [];
  private readonly future: EditorStep[] = [];

  constructor(private readonly maxEntries = 50) {}

  /** The edit that undo takes back, or that redo makes again. */
  last(way: "undo" | "redo"): EditorStep | undefined {
    return (way === "undo" ? this.past : this.future).at(-1);
  }

  /** An edit was made: there is nothing to redo any more. */
  record(step: EditorStep): void {
    this.past.push(step);
    if (this.past.length > this.maxEntries) this.past.shift();
    this.future.length = 0;
  }

  /** last(way) has been taken back, or made again. */
  gone(way: "undo" | "redo"): void {
    const [from, to] = way === "undo" ? [this.past, this.future] : [this.future, this.past];
    const step = from.pop();
    if (step) to.push(step);
  }
}
