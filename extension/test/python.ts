// The world server's own code, asked from a test.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";

/** Python's answer to every document: `judge` defines judge(doc), whose result is JSON. */
export function inPython<T>(judge: string, docs: unknown[]): T[] {
  const r = spawnSync(
    process.env.FW_SIM_TEST_PYTHON || "python3",
    [
      "-c",
      `import json, sys\nsys.path.insert(0, sys.argv[1])\n${judge}\nprint(json.dumps([judge(d) for d in json.load(sys.stdin)]))`,
      path.resolve(__dirname, "../../../world"),
    ],
    { input: JSON.stringify(docs), encoding: "utf8", maxBuffer: 1 << 28 },
  );
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as T[];
}
