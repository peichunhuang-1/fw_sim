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
  try {
    await runTests({
      extensionDevelopmentPath: dev,
      extensionTestsPath: path.join(ext, "dist/test/vscode/index.js"),
      cachePath,
      extensionTestsEnv: env,
      launchArgs: [
        workspace,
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
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
