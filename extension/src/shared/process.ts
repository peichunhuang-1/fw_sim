// Unified child-process runner with streaming line callbacks, ANSI stripping, and AbortSignal safety.

import { spawn } from "node:child_process";
import { createLineSplitter } from "./streams";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Called for each output line (stdout + stderr). */
  onLine?: (line: string) => void;
  /** Called for each raw stderr chunk (used when callers forward stderr directly). */
  onStderr?: (chunk: string) => void;
  /** Strip ANSI escapes before forwarding to `onLine`. */
  stripAnsi?: boolean;
  /** Skip empty/whitespace-only lines when calling `onLine`. */
  skipBlank?: boolean;
  /** Abort signal; kills the child with `killSignal` (default SIGINT). */
  signal?: AbortSignal;
  killSignal?: NodeJS.Signals;
  /** Fallback exit code when process closes with null code (default 1). */
  nullExitCode?: number;
}

export function execProcess(bin: string, args: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const {
    signal,
    onLine,
    onStderr,
    stripAnsi = false,
    skipBlank = false,
    killSignal = "SIGINT",
    nullExitCode = 1,
  } = opts;
  if (signal?.aborted) return Promise.resolve({ code: nullExitCode, stdout: "", stderr: "" });
  return new Promise((resolve, reject) => {
    const p = spawn(bin, [...args], { cwd: opts.cwd, env: opts.env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const splitter = onLine ? createLineSplitter(onLine, { stripAnsi, skipBlank }) : undefined;
    p.stdout.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
      splitter?.feed(d);
    });
    p.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr += d;
      onStderr?.(d);
      splitter?.feed(d);
    });
    const abort = () => p.kill(killSignal);
    signal?.addEventListener("abort", abort, { once: true });
    p.on("error", (e) => {
      signal?.removeEventListener("abort", abort);
      reject(new Error(`cannot run ${bin}: ${e.message}`));
    });
    p.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      splitter?.flush();
      resolve({ code: code ?? nullExitCode, stdout, stderr });
    });
  });
}
