// When each picture of a stream is shown. Pictures come unevenly (the network, VS Code's messages), but each says when
// the world made it: shown a little later than they come, they are as far apart as they were made. How much later is
// measured: what the late ones of the last seconds needed.

interface Closable {
  close(): void;
}

const WINDOW_MS = 3000;
/** Later than this a view would feel slow: worse lateness than that is shown as it comes. */
export const MAX_DELAY_MS = 100;
/** Pictures that wait at most: a decoder has only so many to give. */
const MOST = 8;

export class Playout<T extends Closable> {
  private waiting: { frame: T; stamp: number }[] = [];
  private transits: { at: number; transit: number }[] = []; // when each came, and its stamp to then
  private due = 0; // from a stamp to when it is shown

  /** A picture that the world made at `stamp` (its clock) is here at `now` (ours); both in ms. */
  push(frame: T, stamp: number, now: number): void {
    const last = this.waiting.at(-1);
    if (last && stamp < last.stamp) this.clear();
    this.transits = this.transits.filter((t) => now - t.at < WINDOW_MS);
    this.transits.push({ at: now, transit: now - stamp });
    const sorted = this.transits.map((t) => t.transit).sort((a, b) => a - b);
    const late = sorted[Math.floor(0.95 * (sorted.length - 1))];
    this.due = Math.min(late, sorted[0] + MAX_DELAY_MS);
    this.waiting.push({ frame, stamp });
    if (this.waiting.length > MOST) this.waiting.shift()?.frame.close();
  }

  /** The picture to show at `now`, if there is another; those before it are left out. `hurry`: the newest there is. */
  take(now: number, hurry = false): T | undefined {
    let n = 0;
    while (n < this.waiting.length && (hurry || this.waiting[n].stamp + this.due <= now)) n++;
    const ready = this.waiting.splice(0, n);
    const shown = ready.pop();
    for (const r of ready) r.frame.close();
    return shown?.frame;
  }

  /** How long a picture waits here for the late ones (ms). */
  get delay(): number {
    return this.transits.length ? this.due - Math.min(...this.transits.map((t) => t.transit)) : 0;
  }

  /** Another stream begins. */
  clear(): void {
    for (const w of this.waiting) w.frame.close();
    this.waiting = [];
    this.transits = [];
  }
}
