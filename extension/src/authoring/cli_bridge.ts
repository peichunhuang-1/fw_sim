// Runs the world authoring tools (python -m fw_world.authoring, the same `fw-sim` CLI an LLM uses) from the extension.
// They need their own Python environment (trimesh, usd-core, ...): the managed "authoring" venv, installed on request.

import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { readConfig } from "../config";
import { checkBackendImports, installBackendEnv, managedPythonPath, REQUIRED_MODULES } from "../runtime/env_manager";
import { execProcess } from "../shared/process";
import { ui } from "../ui/dialogs";

/** A failed authoring command: its own message (`{"ok": false, "error": ...}`), or its stderr. */
export class AuthoringError extends Error {}

/** Python that can import the authoring tools: the managed env, else the repo's .venv (development). */
export async function authoringPython(worldDir: string): Promise<string | undefined> {
  const candidates = [
    readConfig().pythonPath,
    managedPythonPath("authoring"),
    path.resolve(worldDir, "..", ".venv", "bin", "python"),
    path.resolve(worldDir, "..", "..", ".venv", "bin", "python"),
  ].filter((p): p is string => !!p && fs.existsSync(p));
  for (const py of candidates) {
    if ((await checkBackendImports(py, "authoring")).ok) return py;
  }
  return undefined;
}

/** What the user is asked before the tools are installed: all of them, or what an environment from before is without. */
async function whatToInstall(): Promise<string> {
  const { missing } = await checkBackendImports(managedPythonPath("authoring"), "authoring");
  return missing.length < REQUIRED_MODULES.authoring.length
    ? "fw sim: the world authoring tools of this version need packages that are not in their Python environment yet " +
        `(${missing.join(", ")}). Install them now?`
    : "fw sim: the world authoring tools (model import with size and front, world check and render) need their own " +
        "Python environment (trimesh, usd-core, matplotlib: 150 MB to download, 700 MB on disk). Install it now?";
}

/** The authoring Python, installing the managed env first when the user agrees; undefined when they decline. */
export async function ensureAuthoringPython(worldDir: string, out: vscode.OutputChannel): Promise<string | undefined> {
  const found = await authoringPython(worldDir);
  if (found) return found;
  const yes = await ui.info(await whatToInstall(), "Install");
  if (yes !== "Install") return undefined;
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: "fw sim: installing the authoring tools",
      cancellable: true,
    },
    async (progress, token) => {
      const ac = new AbortController();
      const cancelSub = token.onCancellationRequested(() => ac.abort());
      try {
        await installBackendEnv(
          "authoring",
          worldDir,
          (p) => {
            out.appendLine(p.line);
            progress.report({ message: p.line.slice(0, 80) });
          },
          ac.signal,
        );
      } finally {
        cancelSub?.dispose();
      }
    },
  );
  return authoringPython(worldDir);
}

/** The node that worldc.cjs runs on: node on PATH, else VS Code's own binary as node. */
export function nodeForWorldc(): string {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, process.platform === "win32" ? "node.exe" : "node");
    if (dir && fs.existsSync(p)) return p;
  }
  return process.execPath;
}

/** Environment for the authoring tools: fw_world importable, worldc runnable, the robots root known. */
export function authoringEnv(worldDir: string): Record<string, string> {
  const cfg = readConfig();
  const nodeBin = nodeForWorldc();
  const env: Record<string, string> = {
    PYTHONPATH: process.env.PYTHONPATH ? `${worldDir}${path.delimiter}${process.env.PYTHONPATH}` : worldDir,
    FW_SIM_NODE: nodeBin,
    PYTHONUNBUFFERED: "1",
  };
  if (nodeBin === process.execPath) env.ELECTRON_RUN_AS_NODE = "1";
  if (cfg.robotsRoot) env.FW_SIM_ROBOTS_ROOT = cfg.robotsRoot;
  return env;
}

/** The arguments before a command: JSON answers, the configured global asset root. */
export function authoringArgs(args: readonly string[]): string[] {
  const root = readConfig().assetsRoot;
  return ["-m", "fw_world.authoring", "--json", ...(root ? ["--assets-root", root] : []), ...args];
}

export interface RunOptions {
  out?: vscode.OutputChannel;
  signal?: AbortSignal;
  /** Exit codes that still carry an answer (world check exits 1 with its problems). */
  okCodes?: number[];
}

/** Runs one `fw-sim` command with --json and returns its answer. */
export async function runAuthoring<T = Record<string, unknown>>(
  python: string,
  worldDir: string,
  args: readonly string[],
  opts: RunOptions = {},
): Promise<T> {
  const argv = authoringArgs(args);
  opts.out?.appendLine(`fw-sim ${args.join(" ")}`);
  const { code, stdout, stderr } = await execProcess(python, argv, {
    env: { ...process.env, ...authoringEnv(worldDir) },
    onStderr: (d) => opts.out?.append(d),
    signal: opts.signal,
    killSignal: "SIGTERM",
    nullExitCode: -1,
  });
  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new AuthoringError(`fw-sim ${args[0]} ${args[1] ?? ""} failed: ${(stderr || stdout).trim().slice(-800)}`);
  }
  const acceptedNonZero = code !== 0 && (opts.okCodes ?? []).includes(code);
  const failed = data && typeof data === "object" && (data as { ok?: unknown; error?: unknown }).error !== undefined;
  if (!acceptedNonZero && failed && (data as { ok?: unknown }).ok === false) {
    throw new AuthoringError(String((data as { error: unknown }).error));
  }
  if (code !== 0 && !acceptedNonZero) {
    throw new AuthoringError(`fw-sim ${args.join(" ")} exited ${code}: ${stderr.trim().slice(-800)}`);
  }
  return data as T;
}

/** The MCP server entry for .mcp.json: the same tools over stdio, for Claude Code or any MCP client. */
export function mcpServerEntry(python: string, worldDir: string): Record<string, unknown> {
  const env = authoringEnv(worldDir);
  delete env.PYTHONUNBUFFERED;
  return { command: python, args: authoringArgs(["mcp"]).filter((a) => a !== "--json"), env };
}
