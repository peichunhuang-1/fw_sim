// Isolated per-backend Python virtual environment manager (no vscode dependency).
// Keeps each simulator backend's Python dependencies cleanly separated under
// ~/.local/share/fw_sim/envs/<backend> so Genesis, MuJoCo, and Mock never conflict.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { errorMessage } from "../shared/format";
import { execProcess, type ExecResult } from "../shared/process";
import { type BackendKind, type PullProgress } from "../shared/types";

export type LocalBackendKind = Exclude<BackendKind, "isaac" | "remote">;
/** A managed environment: a local backend's, or the world authoring tools' (fw-sim CLI / MCP server). */
export type EnvKind = LocalBackendKind | "authoring";

export const REQUIRED_MODULES: Record<EnvKind, readonly string[]> = {
  mock: ["yaml", "numpy"],
  mujoco: ["yaml", "numpy", "mujoco"],
  genesis: ["yaml", "numpy", "genesis"],
  authoring: ["yaml", "numpy", "trimesh", "collada", "pxr", "mujoco", "PIL", "matplotlib", "mcp"],
};

export const PREFERRED_PYTHON_MINOR = "3.12";

export function minPythonVersion(backend: EnvKind, platform = process.platform): [number, number] {
  // Genesis's `quadrants` compiler provides macOS ARM64 wheels starting at Python 3.12
  if (backend === "genesis" && platform === "darwin") return [3, 12];
  return [3, 10];
}

export function versionAtLeast(v: [number, number], min: [number, number]): boolean {
  return v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]);
}

export function defaultEnvsRoot(home = os.homedir()): string {
  return process.env.FW_SIM_ENVS_DIR || path.join(home, ".local", "share", "fw_sim", "envs");
}

export function managedEnvDir(backend: EnvKind, envsRoot = defaultEnvsRoot()): string {
  return path.join(envsRoot, backend);
}

export function managedPythonPath(backend: EnvKind, envsRoot = defaultEnvsRoot()): string {
  const dir = managedEnvDir(backend, envsRoot);
  return process.platform === "win32" ? path.join(dir, "Scripts", "python.exe") : path.join(dir, "bin", "python");
}

export function requirementsFile(worldDir: string, backend: EnvKind): string {
  return path.join(worldDir, "requirements", `${backend}.txt`);
}

function execStreaming(
  bin: string,
  args: string[],
  onLine?: (line: string) => void,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return execProcess(bin, args, { onLine, stripAnsi: true, signal });
}

async function hasBinary(bin: string): Promise<boolean> {
  try {
    const r = await execStreaming(bin, ["--version"]);
    return r.code === 0;
  } catch {
    return false;
  }
}

/** Locates `uv` on PATH or common macOS/Linux install locations (GUI VS Code often omits Homebrew/cargo PATH). */
export async function findUvBinary(home = os.homedir()): Promise<string | undefined> {
  const candidates = [
    "uv",
    path.join(home, ".local", "bin", "uv"),
    path.join(home, ".cargo", "bin", "uv"),
    "/opt/homebrew/bin/uv",
    "/usr/local/bin/uv",
  ];
  for (const c of candidates) {
    if (c.includes(path.sep) && !fs.existsSync(c)) continue;
    if (await hasBinary(c)) return c;
  }
  return undefined;
}

/** Queries a Python binary's `[major, minor]` version, or undefined if unusable. */
export async function probePythonVersion(bin: string): Promise<[number, number] | undefined> {
  try {
    const r = await execStreaming(bin, ["-c", "import sys; print(f'{sys.version_info[0]}.{sys.version_info[1]}')"]);
    if (r.code !== 0) return undefined;
    const m = r.stdout.trim().match(/^(\d+)\.(\d+)$/);
    return m ? [Number(m[1]), Number(m[2])] : undefined;
  } catch {
    return undefined;
  }
}

/** Checks whether a Python binary has a usable `pip` module (partial or uv-created venvs may omit it). */
export async function probePythonHasPip(bin: string): Promise<boolean> {
  try {
    const r = await execStreaming(bin, ["-m", "pip", "--version"]);
    return r.code === 0;
  } catch {
    return false;
  }
}

/** Finds a host Python meeting `minPythonVersion(backend)` (scanning Homebrew/Framework/PATH locations). */
export async function findSuitablePython(
  backend: EnvKind,
  explicitBase?: string,
  platform = process.platform,
): Promise<{ bin: string; version: [number, number] } | undefined> {
  const min = minPythonVersion(backend, platform);
  const candidates: string[] = [];
  if (explicitBase && explicitBase !== "python3") candidates.push(explicitBase);
  const versions = ["3.12", "3.13", "3.11", "3.10"];
  if (platform === "darwin") {
    for (const v of versions) candidates.push(`/opt/homebrew/bin/python${v}`);
    for (const v of versions) candidates.push(`/usr/local/bin/python${v}`);
    for (const v of versions) candidates.push(`/Library/Frameworks/Python.framework/Versions/${v}/bin/python3`);
  }
  for (const v of versions) candidates.push(`python${v}`);
  candidates.push("python3");

  const seen = new Set<string>();
  for (const c of candidates) {
    if (seen.has(c)) continue;
    seen.add(c);
    if (c.includes(path.sep) && !fs.existsSync(c)) continue;
    const ver = await probePythonVersion(c);
    if (ver && versionAtLeast(ver, min) && ver[0] === 3 && ver[1] <= 13) {
      return { bin: c, version: ver };
    }
  }
  return undefined;
}

export interface EnvCheckResult {
  ok: boolean;
  python: string;
  missing: string[];
  error?: string;
}

/** Checks whether `pythonBin` can import all modules required by `backend`. */
export async function checkBackendImports(pythonBin: string, backend: EnvKind): Promise<EnvCheckResult> {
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
    return { ok: false, python: pythonBin, missing: [...mods], error: errorMessage(e) };
  }
}

const inFlightInstalls = new Map<string, Promise<string>>();

/**
 * Installs an isolated virtual environment for `backend` under `<envsRoot>/<backend>`
 * using `world/requirements/<backend>.txt`.
 * - Prefers `uv` (with `--python 3.12`, which auto-downloads standalone Python 3.12 on fresh macOS/Linux hosts).
 * - Falls back to scanning Homebrew / Framework / PATH Python (>= 3.12 for Genesis on macOS, >= 3.10 otherwise).
 */
export function installBackendEnv(
  backend: EnvKind,
  worldDir: string,
  onProgress: (p: PullProgress) => void,
  signal?: AbortSignal,
  envsRoot = defaultEnvsRoot(),
  basePython?: string,
  uvBinOverride?: string | null,
): Promise<string> {
  const key = `${path.resolve(envsRoot)}:${backend}`;
  const existing = inFlightInstalls.get(key);
  if (existing) return existing;
  const work = doInstallBackendEnv(backend, worldDir, onProgress, signal, envsRoot, basePython, uvBinOverride).finally(
    () => {
      if (inFlightInstalls.get(key) === work) inFlightInstalls.delete(key);
    },
  );
  inFlightInstalls.set(key, work);
  return work;
}

async function doInstallBackendEnv(
  backend: EnvKind,
  worldDir: string,
  onProgress: (p: PullProgress) => void,
  signal?: AbortSignal,
  envsRoot = defaultEnvsRoot(),
  basePython?: string,
  uvBinOverride?: string | null,
): Promise<string> {
  const req = requirementsFile(worldDir, backend);
  if (!fs.existsSync(req)) {
    throw new Error(`requirements file not found: ${req}`);
  }
  const envDir = managedEnvDir(backend, envsRoot);
  const py = managedPythonPath(backend, envsRoot);
  fs.mkdirSync(path.dirname(envDir), { recursive: true });

  const min = minPythonVersion(backend);
  const uvBin = uvBinOverride === undefined ? await findUvBinary() : (uvBinOverride ?? undefined);
  const emit = (done: number, line: string) => onProgress({ layers: 3, done, line });

  // Recreate existing venv if its Python is unusable/too old, or missing pip when installing without uv
  // (e.g. a prior `python -m venv` failed in ensurepip after creating bin/python, or a uv venv without pip).
  if (fs.existsSync(py)) {
    const existingVer = await probePythonVersion(py);
    if (!existingVer || !versionAtLeast(existingVer, min)) {
      emit(0, `recreating ${backend} environment (existing Python < ${min.join(".")})…`);
      fs.rmSync(envDir, { recursive: true, force: true });
    } else if (!uvBin && !(await probePythonHasPip(py))) {
      emit(0, `recreating ${backend} environment (existing venv is missing pip)…`);
      fs.rmSync(envDir, { recursive: true, force: true });
    }
  } else if (fs.existsSync(envDir)) {
    fs.rmSync(envDir, { recursive: true, force: true });
  }

  if (!fs.existsSync(py)) {
    try {
      if (uvBin) {
        emit(0, `creating isolated ${backend} Python ${PREFERRED_PYTHON_MINOR} environment via uv at ${envDir}…`);
        const r = await execStreaming(
          uvBin,
          ["venv", "--python", PREFERRED_PYTHON_MINOR, envDir],
          (l) => emit(0, l),
          signal,
        );
        if (signal?.aborted) throw new Error("installation cancelled");
        if (r.code !== 0) throw new Error(`creating venv via uv failed: ${(r.stderr || r.stdout).trim()}`);
      } else {
        const found = await findSuitablePython(backend, basePython);
        if (!found) {
          const hint =
            process.platform === "darwin"
              ? "Install uv ('brew install uv') or Python 3.12 ('brew install python@3.12'), then retry."
              : "Install uv (https://docs.astral.sh/uv/) or Python 3.12, then retry.";
          throw new Error(`no Python >= ${min.join(".")} found for ${backend}. ${hint}`);
        }
        emit(0, `creating isolated ${backend} environment at ${envDir} (${found.bin} ${found.version.join(".")})…`);
        const r = await execStreaming(found.bin, ["-m", "venv", envDir], (l) => emit(0, l), signal);
        if (signal?.aborted) throw new Error("installation cancelled");
        if (r.code !== 0) throw new Error(`creating venv failed: ${(r.stderr || r.stdout).trim()}`);
      }
    } catch (e) {
      // Remove any half-created venv (e.g. Debian/Ubuntu `python -m venv` creates bin/python before ensurepip fails)
      fs.rmSync(envDir, { recursive: true, force: true });
      throw e;
    }
  }

  emit(1, `installing ${backend} packages from ${req}…`);
  const installCmd: [string, string[]] = uvBin
    ? [uvBin, ["pip", "install", "--python", py, "-r", req]]
    : [py, ["-m", "pip", "install", "-r", req]];
  const r = await execStreaming(installCmd[0], installCmd[1], (l) => emit(1, l), signal);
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
