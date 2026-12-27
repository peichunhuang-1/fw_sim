// Unit tests for per-backend isolated environment resolution, import probing, bundled requirements,
// and lightweight per-backend Docker container run arguments.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { backendContainerRunArgs } from "../src/docker";
import {
  checkBackendImports,
  findSuitablePython,
  installBackendEnv,
  managedEnvDir,
  managedPythonPath,
  minPythonVersion,
  probePythonHasPip,
  requirementsFile,
  versionAtLeast,
} from "../src/runtime/env_manager";
import { LocalProcessRuntime, resolvePythonBin } from "../src/runtime/local_runtime";
import { DEFAULTS } from "../src/settings";

const DIST_WORLD = path.resolve(__dirname, "..", "world"); // dist/test -> dist/world
const REPO = path.resolve(__dirname, "..", "..", "..");
const REPO_VENV_PY = path.join(REPO, ".venv", "bin", "python");

test("bundled dist/world/requirements includes mock, mujoco, and genesis", () => {
  for (const backend of ["mock", "mujoco", "genesis"] as const) {
    const req = requirementsFile(DIST_WORLD, backend);
    assert.ok(fs.existsSync(req), `expected bundled requirements file: ${req}`);
    const text = fs.readFileSync(req, "utf8");
    assert.match(text, /-r base\.txt/);
  }
});

test("resolvePythonBin prefers explicit pythonPath, then managed per-backend venv, then repo .venv", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-envs-"));
  try {
    assert.equal(
      resolvePythonBin({ ...DEFAULTS, pythonPath: "/custom/python" }, DIST_WORLD, "mujoco", tmp),
      "/custom/python",
    );
    const managedPy = managedPythonPath("mujoco", tmp);
    fs.mkdirSync(path.dirname(managedPy), { recursive: true });
    fs.writeFileSync(managedPy, "");
    assert.equal(resolvePythonBin(DEFAULTS, DIST_WORLD, "mujoco", tmp), managedPy);
    // Another backend without its own managed venv falls back cleanly
    const other = resolvePythonBin(DEFAULTS, DIST_WORLD, "genesis", tmp);
    assert.notEqual(other, managedPy);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("checkBackendImports & LocalProcessRuntime.inspect detect installed vs missing backend packages", async () => {
  if (!fs.existsSync(REPO_VENV_PY)) return;
  const mockCheck = await checkBackendImports(REPO_VENV_PY, "mock");
  assert.equal(mockCheck.ok, true);
  assert.deepEqual(mockCheck.missing, []);

  const mjCheck = await checkBackendImports(REPO_VENV_PY, "mujoco");
  assert.equal(mjCheck.ok, true);

  const genCheck = await checkBackendImports(REPO_VENV_PY, "genesis");
  assert.equal(genCheck.ok, false);
  assert.ok(genCheck.missing.includes("genesis"));

  const genRt = new LocalProcessRuntime("genesis", true);
  const info = await genRt.inspect({ ...DEFAULTS, backend: "genesis", pythonPath: REPO_VENV_PY }, REPO, DIST_WORLD);
  assert.equal(info.available, true);
  assert.equal(info.needsPrepare, true);
  assert.match(info.detail ?? "", /missing genesis/);
});

test("backendContainerRunArgs configures lightweight MuJoCo (CPU) and Genesis (GPU) containers", () => {
  const mjArgs = backendContainerRunArgs(DEFAULTS, "fw-sim-mujoco:humble", "/ext/dist/world", {
    gpu: false,
    root: "/data/robots",
    hostEnv: {},
  });
  assert.ok(!mjArgs.includes("--gpus"));
  assert.ok(mjArgs.includes("fw-sim-mujoco:humble"));
  assert.ok(!mjArgs.some((a) => a.startsWith("LD_LIBRARY_PATH=")));
  assert.ok(mjArgs.includes("ROS_DOMAIN_ID=0"));
  assert.ok(mjArgs.some((a) => a.includes("target=/robots")));
  const withAssets = backendContainerRunArgs({ ...DEFAULTS, assetsRoot: "/data/libs" }, "img", "/ext/dist/world", {
    world: { folder: "/w", json: "{}" },
    volumes: { fw_sim_cache_genesis: "/root/.cache" },
    hostEnv: {},
  });
  assert.ok(withAssets.some((a) => a.includes("target=/assets/global")));
  assert.ok(withAssets.some((a) => a.includes("target=/scene")));
  assert.ok(withAssets.includes("fw_sim_cache_genesis:/root/.cache:rw"));
  assert.ok(withAssets.indexOf("img") > withAssets.indexOf("FW_SIM_WORLD={}"));

  const genArgs = backendContainerRunArgs(DEFAULTS, "fw-sim-genesis:humble", "/ext/dist/world", {
    gpu: true,
    hostEnv: {},
  });
  assert.ok(genArgs.includes("--gpus"));
  assert.ok(genArgs.includes("fw-sim-genesis:humble"));
});

test("minPythonVersion and findSuitablePython require Python 3.12+ for Genesis on macOS", async () => {
  assert.deepEqual(minPythonVersion("genesis", "darwin"), [3, 12]);
  assert.deepEqual(minPythonVersion("genesis", "linux"), [3, 10]);
  assert.deepEqual(minPythonVersion("mujoco", "darwin"), [3, 10]);
  assert.equal(versionAtLeast([3, 12], [3, 12]), true);
  assert.equal(versionAtLeast([3, 9], [3, 12]), false);

  const found = await findSuitablePython("genesis");
  if (found) {
    assert.equal(versionAtLeast(found.version, minPythonVersion("genesis")), true);
  }
});

test("installBackendEnv cleans up partial venv when venv creation fails", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-venv-fail-"));
  try {
    const worldDir = path.join(tmp, "world");
    fs.mkdirSync(path.join(worldDir, "requirements"), { recursive: true });
    fs.writeFileSync(path.join(worldDir, "requirements", "mock.txt"), "");
    const envsRoot = path.join(tmp, "envs");

    // Fake python that reports 3.12, creates a partial venv/bin/python, then fails like missing ensurepip
    const fakePy = path.join(tmp, "fake-python3");
    fs.writeFileSync(
      fakePy,
      [
        "#!/bin/sh",
        'if [ "$1" = "-c" ]; then echo "3.12"; exit 0; fi',
        'if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then',
        '  mkdir -p "$3/bin"',
        '  ln -sf /usr/bin/python3 "$3/bin/python"',
        '  echo "ensurepip is not available" >&2',
        "  exit 1",
        "fi",
        "exit 1",
      ].join("\n"),
      { mode: 0o755 },
    );

    await assert.rejects(
      () => installBackendEnv("mock", worldDir, () => {}, undefined, envsRoot, fakePy, null),
      /creating venv failed: ensurepip is not available/,
    );
    assert.equal(fs.existsSync(managedEnvDir("mock", envsRoot)), false, "partial venv directory should be removed");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("probePythonHasPip detects pip-less venv and installBackendEnv recreates it", async (t) => {
  const found = await findSuitablePython("mock");
  if (!found) {
    if (process.env.CI) assert.fail("no suitable python for mock backend in CI");
    t.skip("no suitable python for mock backend");
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-venv-nopip-"));
  try {
    const envsRoot = path.join(tmp, "envs");
    const envDir = managedEnvDir("mock", envsRoot);
    const py = managedPythonPath("mock", envsRoot);
    execFileSync(found.bin, ["-m", "venv", "--without-pip", envDir]);
    assert.equal(await probePythonHasPip(py), false);

    // Trigger installBackendEnv with a fake requirements file; verify it logs recreation & recreates with pip
    const worldDir = path.join(tmp, "world");
    fs.mkdirSync(path.join(worldDir, "requirements"), { recursive: true });
    fs.writeFileSync(path.join(worldDir, "requirements", "mock.txt"), "");
    const lines: string[] = [];
    // Expect import verification to fail (empty requirements), NOT `No module named pip`
    await assert.rejects(
      () => installBackendEnv("mock", worldDir, (p) => lines.push(p.line), undefined, envsRoot, found.bin, null),
      /installed mock env still missing:/,
    );
    assert.ok(
      lines.some((l) => l.includes("missing pip")),
      `expected recreation log, got: ${lines.join(" | ")}`,
    );
    assert.equal(await probePythonHasPip(py), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
