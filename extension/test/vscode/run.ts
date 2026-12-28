// The extension in a real VS Code (@vscode/test-electron), against a world of its own: container
// fw_sim_vscode, control port 47814, ROS_DOMAIN_ID 80. Run by tests/test_vscode.sh in fw's
// fw-dev-editor image (Xvfb, Electron's libraries, Node 22, ROS Humble), never against the desktop.
// FW_SIM_VSIX=<file>: the same tests against that .vsix, installed into a fresh extensions dir
// (FW_SIM_EXT_DIR: a host path, the world's docker mounts dist/world from it) instead of the dev build.
// FW_SIM_WORK: a writable host folder with a copy of examples/rover (the tests edit its robot.yaml).
import { downloadAndUnzipVSCode, resolveCliArgsFromVSCodeExecutablePath, runTests } from "@vscode/test-electron";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const SETTINGS = {
  "fwSim.containerName": "fw_sim_vscode",
  "fwSim.controlPort": 47814,
  "fwSim.viewPort": 47850,
  "fwSim.rosDomainId": 80,
};

async function main() {
  const ext = path.resolve(__dirname, "../../..");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-vscode-"));
  // the window's folder is the world's, which the world's docker run mounts at /scene: a host folder (FW_SIM_WORK,
  // mounted at its own path by test_vscode.sh; docker resolves bind paths on the host), readable by the world's user
  const workspace = path.join(process.env.FW_SIM_WORK || scratch, "workspace");
  fs.mkdirSync(workspace, { mode: 0o755 });
  // the world's settings are machine-scoped: they go in the (throwaway) user settings
  const user = path.join(scratch, "ud", "User");
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, "settings.json"), JSON.stringify(SETTINGS, null, 1));
  const cachePath = process.env.VSCODE_TEST_CACHE || path.join(ext, ".vscode-test");
  const vsix = process.env.FW_SIM_VSIX;
  let dev = ext;
  let extArgs = ["--disable-extensions"];
  const env: Record<string, string> = {
    FW_SIM_REPO: path.resolve(ext, ".."),
    FW_TEST_GREP: process.env.FW_TEST_GREP ?? "",
    FW_SIM_WORK: process.env.FW_SIM_WORK ?? "",
    // the tests' own assets folder (test_vscode.sh made its robots/), never the user's
    FW_ASSETS_DIR: process.env.FW_SIM_WORK || path.join(scratch, "assets"),
    // the world's docker run mounts the OmniPerception tables from the host: a host folder (FW_SIM_WORK), not the
    // test container's /root, which the host's docker cannot find
    ...(process.env.FW_SIM_WORK
      ? { FW_SIM_OMNIPERCEPTION_DIR: path.join(process.env.FW_SIM_WORK, "omniperception") }
      : {}),
  };
  if (vsix) {
    const extDir = process.env.FW_SIM_EXT_DIR!;
    const code = await downloadAndUnzipVSCode({ cachePath });
    const [cli, ...cliArgs] = resolveCliArgsFromVSCodeExecutablePath(code);
    execFileSync(
      cli,
      [
        ...cliArgs,
        "--extensions-dir",
        extDir,
        "--user-data-dir",
        path.join(scratch, "ud"),
        ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
        "--install-extension",
        vsix,
      ],
      { stdio: "inherit" },
    );
    // the tests need a development extension to run from: an empty one, so fw.fw-sim is the installed one
    dev = path.join(scratch, "host");
    fs.mkdirSync(dev);
    fs.writeFileSync(
      path.join(dev, "package.json"),
      JSON.stringify({ name: "fw-sim-test-host", publisher: "fw", version: "0.0.0", engines: { vscode: "^1.90.0" } }),
    );
    extArgs = ["--extensions-dir", extDir];
    Object.assign(env, { FW_SIM_TEST_API: "1", FW_SIM_EXPECT_INSTALLED: extDir });
  }
  const open = (folder: string, extra: Record<string, string> = {}) =>
    runTests({
      extensionDevelopmentPath: dev,
      extensionTestsPath: path.join(ext, "dist/test/vscode/index.js"),
      cachePath,
      extensionTestsEnv: { ...env, ...extra },
      launchArgs: [
        folder,
        ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
        ...extArgs,
        "--user-data-dir",
        path.join(scratch, "ud"),
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--disable-background-timer-throttling",
        "--disable-features=CalculateNativeWinOcclusion",
      ],
    });
  try {
    const windows = env.FW_TEST_GREP === "windows"; // only these
    if (!windows) await open(workspace);
    if (windows) env.FW_TEST_GREP = "";
    if (!env.FW_TEST_GREP) await afterTheWindow(open, path.dirname(workspace));
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** What becomes of the world once its window has closed: one VS Code after another (windows.test.ts), and docker. */
async function afterTheWindow(open: (folder: string, env: Record<string, string>) => Promise<number>, dir: string) {
  const [yard, field] = ["yard", "field"].map((name) => {
    const folder = path.join(dir, name);
    fs.mkdirSync(folder, { mode: 0o755 });
    fs.writeFileSync(path.join(folder, "world.yaml"), `fw_world: 1\nname: ${name}\n`, { mode: 0o644 });
    return folder;
  });
  const container = () =>
    execFileSync(
      "docker",
      ["inspect", "--format", "{{.Id}} {{.State.Status}} {{.State.ExitCode}}", SETTINGS["fwSim.containerName"]],
      { encoding: "utf8" },
    )
      .trim()
      .split(" ");
  const later = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
  const check = (ok: boolean, what: string) => {
    if (!ok) throw new Error(`not so: ${what}; the container: ${container().join(" ")}`);
    console.log(`    ok: ${what}`);
  };

  await open(yard, { FW_SIM_WINDOW: "starts" });
  const [id] = container();
  check(container()[1] === "running", "the window has just closed: the world still runs");
  await open(yard, { FW_SIM_WINDOW: "comes back" });
  await later(45);
  check(container().join(" ") === `${id} running 0`, "a window came back in time, set to keep running: it runs on");
  await open(field, { FW_SIM_WINDOW: "of another world" });
  check(
    container()[0] !== id && container()[1] === "running",
    "another folder's window put its own world in its place",
  );
  await later(45);
  check(container().slice(1).join(" ") === "exited 0", "no window for 30 s: the world has ended, and well");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
