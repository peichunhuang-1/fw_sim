// Line-buffered stream splitter used by child-process log followers and CLI runners.

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
// Matches ANSI CSI (\x1b[...m, cursor moves, etc.) and OSC (\x1b]...BEL/ST) escape sequences.
const ANSI_RE = new RegExp(`${ESC}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\))`, "g");

/** Strips ANSI terminal escape codes so VS Code's plain-text OutputChannel stays readable. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export interface LineSplitter {
  feed(chunk: string): void;
  flush(): void;
}

export function createLineSplitter(onLine: (line: string) => void, skipBlank = false): LineSplitter {
  let partial = "";
  const emit = (raw: string) => {
    const clean = stripAnsi(raw);
    if (!skipBlank || clean.trim()) onLine(clean);
  };
  return {
    feed(chunk: string) {
      const lines = (partial + chunk).split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const line of lines) emit(line);
    },
    flush() {
      if (partial) emit(partial);
      partial = "";
    },
  };
}
