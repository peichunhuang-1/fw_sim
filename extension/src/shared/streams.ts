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

export interface LineSplitterOptions {
  stripAnsi?: boolean;
  skipBlank?: boolean;
}

export function createLineSplitter(
  onLine: (line: string) => void,
  opts: boolean | LineSplitterOptions = false,
): LineSplitter {
  const { stripAnsi: cleanAnsi = true, skipBlank = false } = typeof opts === "boolean" ? { skipBlank: opts } : opts;
  let partial = "";
  const emit = (raw: string) => {
    const line = cleanAnsi ? stripAnsi(raw) : raw;
    if (!skipBlank || line.trim()) onLine(line);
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
