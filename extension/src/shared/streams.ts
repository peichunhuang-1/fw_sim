// Line-buffered stream splitter used by child-process log followers and CLI runners.

export interface LineSplitter {
  feed(chunk: string): void;
  flush(): void;
}

export function createLineSplitter(onLine: (line: string) => void, skipBlank = false): LineSplitter {
  let partial = "";
  return {
    feed(chunk: string) {
      const lines = (partial + chunk).split(/\r?\n/);
      partial = lines.pop() ?? "";
      for (const line of lines) {
        if (!skipBlank || line.trim()) onLine(line);
      }
    },
    flush() {
      if (partial && (!skipBlank || partial.trim())) onLine(partial);
      partial = "";
    },
  };
}
