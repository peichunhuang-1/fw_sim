// Isolated per-backend Python virtual environment manager (no vscode dependency).
// Keeps each simulator backend's Python dependencies cleanly separated under
// ~/.local/share/fw_sim/envs/<backend> so Genesis, MuJoCo, and Mock never conflict.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PullProgress } from "../docker";
import { createLineSplitter } from "../shared/streams";
import { BackendKind } from "../shared/types";

export type LocalBackendKind = Exclude<BackendKind, "isaac" | "remote">;

export const REQUIRED_MODULES: Record<LocalBackendKind, readonly string[]> = {
  mock: ["yaml", "numpy"],
  mujoco: ["yaml", "numpy", "mujoco"],
  genesis: ["yaml", "numpy", "genesis"],
};

export function defaultEnvsRoot(home = os.homedir()): string {
  return process.env.FW_SIM_ENVS_DIR || path.join(home, ".local", "share", "fw_sim", "envs");
}

export function managedEnvDir(backend: LocalBackendKind, envsRoot = defaultEnvsRoot()): string {
  return path.join(envsRoot, backend);
}

export function managedPythonPath(backend: LocalBackendKind, envsRoot = defaultEnvsRoot()): string {
  const dir = managedEnvDir(backend, envsRoot);
  return process.platform === "win32" ? path.join(dir, "Scripts", "python.exe") : path.join(dir, "bin", "python");
}

export function requirementsFile(worldDir: string, backend: LocalBackendKind): string {
  return path.join(worldDir, "requirements", `${backend}.txt`);
}

interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

function execStreaming(
  bin: string,
  args: string[],
  onLine?: (line: string) => void,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const splitter = onLine ? createLineSplitter(onLine, true) : undefined;
    p.stdout.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
      splitter?.feed(d);
    });
    p.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr += d;
      splitter?.feed(d);
    });
    const abort = () => p.kill("SIGINT");
    signal?.addEventListener("abort", abort);
    p.on("error", (e) => reject(new Error(`cannot run ${bin}: ${e.message}`)));
    p.on("close", (code) => {
      signal?.removeEventListener("abort", abort);
      splitter?.flush();
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function hasBinary(bin: string): Promise<boolean> {
  try {
    const r = await execStreaming(bin, ["--version"]);
    return r.code === 0;
  } catch {
    return false;
  }
}

export interface EnvCheckResult {
  ok: boolean;
  python: string;
  missing: string[];
  error?: string;
}

/** Checks whether `pythonBin` can import all modules required by `backend`. */
export async function checkBackendImports(pythonBin: string, backend: LocalBackendKind): Promise<EnvCheckResult> {
  const mods = REQUIRED_MODULES[backend];
  const script =
    "import importlib, json, sys; " +
    `mods = ${JSON.stringify(mods)}; ` +
    "missing = [];\n" +
    "for m in mods:\n" +
    "  try: importlib.import_module(m)\n" +
    "  except Exception: missing.append(m)\n" +
    "print(json.dumps(missing))\n";
  try {
    const r = await execStreaming(pythonBin, ["-c", script]);
    if (r.code !== 0) {
      return { ok: false, python: pythonBin, missing: [...mods], error: (r.stderr || r.stdout).trim() };
    }
    const missing = JSON.parse(r.stdout.trim() || "[]") as string[];
    return { ok: missing.length === 0, python: pythonBin, missing };
  } catch (e) {
    return { ok: false, python: pythonBin, missing: [...mods], error: (e as Error).message };
  }
}

/**
 * Installs an isolated virtual environment for `backend` under `<envsRoot>/<backend>`
 * using `world/requirements/<backend>.txt`. Prefers `uv` when available, else `python3 -m venv` + `pip`.
 */
export async function installBackendEnv(
  backend: LocalBackendKind,
  worldDir: string,
  onProgress: (p: PullProgress) => void,
  signal?: AbortSignal,
  envsRoot = defaultEnvsRoot(),
  basePython = "python3",
): Promise<string> {
  const req = requirementsFile(worldDir, backend);
  if (!fs.existsSync(req)) {
    throw new Error(`requirements file not found: ${req}`);
  }
  const envDir = managedEnvDir(backend, envsRoot);
  const py = managedPythonPath(backend, envsRoot);
  fs.mkdirSync(path.dirname(envDir), { recursive: true });

  const useUv = await hasBinary("uv");
  const emit = (done: number, line: string) => onProgress({ layers: 3, done, line });

  if (!fs.existsSync(py)) {
    emit(0, `creating isolated ${backend} environment at ${envDir} (${useUv ? "uv" : basePython})…`);
    const venvCmd = useUv ? ["uv", ["venv", envDir]] : [basePython, ["-m", "venv", envDir]];
    const r = await execStreaming(venvCmd[0] as string, venvCmd[1] as string[], (l) => emit(0, l), signal);
    if (signal?.aborted) throw new Error("installation cancelled");
    if (r.code !== 0) throw new Error(`creating venv failed: ${(r.stderr || r.stdout).trim()}`);
  }

  emit(1, `installing ${backend} packages from ${req}…`);
  const installCmd = useUv
    ? ["uv", ["pip", "install", "--python", py, "-r", req]]
    : [py, ["-m", "pip", "install", "-r", req]];
  const r = await execStreaming(installCmd[0] as string, installCmd[1] as string[], (l) => emit(1, l), signal);
  if (signal?.aborted) throw new Error("installation cancelled");
  if (r.code !== 0) throw new Error(`installing ${backend} dependencies failed: ${(r.stderr || r.stdout).trim()}`);

  emit(2, `verifying ${backend} imports…`);
  const check = await checkBackendImports(py, backend);
  if (!check.ok) {
    throw new Error(`installed ${backend} env still missing: ${check.missing.join(", ")}`);
  }
  emit(3, `${backend} environment ready at ${envDir}`);
  return py;
}
