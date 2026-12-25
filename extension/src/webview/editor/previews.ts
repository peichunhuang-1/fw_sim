// What a paused world is shown while the mouse holds something: ahead of world.yaml, which has it once it is let go.

import type { EditorToHostMessage } from "../../shared/webview_protocol";

const EVERY_MS = 50;

/** Sends at most that often, and always what came last: the pointer may stand still any time. */
export class Previews {
  private pending: number | undefined;
  private sent = -Infinity;

  constructor(private readonly post: (m: EditorToHostMessage) => void) {}

  show(m: EditorToHostMessage): void {
    this.stop();
    const wait = Math.max(0, this.sent + EVERY_MS - performance.now());
    this.pending = window.setTimeout(() => this.showNow(m), wait);
  }

  showNow(m: EditorToHostMessage): void {
    this.stop();
    this.sent = performance.now();
    this.post(m);
  }

  /** What was not sent yet is out of date: what follows says it all. */
  stop(): void {
    clearTimeout(this.pending);
  }
}
