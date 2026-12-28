// The files of the host's that the page shows things by: each asked for once it is wanted, and again once it is another.

import { errorMessage } from "../../shared/format";
import type { EditorToHostMessage, FileKind, HostToEditorMessage } from "../../shared/webview_protocol";

/** Those of one kind, as what the page makes of them. */
export class Files<T> {
  /** Those that there are, with their versions. */
  private there: Record<string, string> = {};
  /** What was asked for, with the version that was asked for last. */
  private readonly asked = new Map<string, { version: string; it?: T }>();
  /** What others took the place of, or is of nothing any more; it may still be on the screen. */
  private gone: T[] = [];

  /** `read`: makes one of a file, or throws; `letGo`: it is shown nowhere any more; `changed`: there is another one, or
   * none for its file cannot be read. */
  constructor(
    private readonly kind: FileKind,
    private readonly post: (m: EditorToHostMessage) => void,
    private readonly read: (suffix: string, bytes: Uint8Array) => Promise<T>,
    private readonly letGo: (it: T) => void,
    private readonly changed: (ref: string) => void,
  ) {}

  /** There are these now, by their names, with their versions. It lets go of what is not of them: nothing is shown now. */
  keep(there: Record<string, string>): void {
    this.there = there;
    for (const [ref, { it }] of this.asked) {
      if (ref in there) continue;
      if (it) this.gone.push(it);
      this.asked.delete(ref);
    }
    this.gone.forEach(this.letGo);
    this.gone = [];
  }

  /** One is to be shown: it is asked for, unless it is here or on its way. */
  want(ref: string): void {
    const { [ref]: version } = this.there;
    const had = this.asked.get(ref);
    if (version === undefined || had?.version === version) return;
    this.asked.set(ref, { ...had, version }); // what was there is shown until the other is
    this.post({ type: "wantFile", kind: this.kind, ref });
  }

  /** What there is to be shown of it, if it is here. */
  get(ref: string): T | undefined {
    return this.asked.get(ref)?.it;
  }

  /** One that was asked for has come. */
  async take({ ref, version, suffix, bytes }: Extract<HostToEditorMessage, { type: "file" }>): Promise<void> {
    let it: T | undefined;
    try {
      it = await this.read(suffix, bytes);
    } catch (e) {
      this.post({ type: "unread", kind: this.kind, ref, why: errorMessage(e) });
    }
    const had = this.asked.get(ref);
    if (had?.version !== version) return it && this.letGo(it); // another one was asked for meanwhile, or none
    if (had.it) this.gone.push(had.it);
    this.asked.set(ref, { version, it });
    this.changed(ref);
  }
}
