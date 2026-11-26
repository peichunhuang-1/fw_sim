// The extension in a real VS Code (@vscode/test-electron), against a world of its own: container
// fw_sim_vscode, control port 47814, ROS_DOMAIN_ID 80. Run by tests/test_vscode.sh in fw's
// fw-dev-editor image (Xvfb, Electron's libraries, Node 22, ROS Humble), never against the desktop.
import { runTests } from "@vscode/test-electron";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const SETTINGS = {
  "fwSim.containerName": "fw_sim_vscode", "fwSim.controlPort": 47814, "fwSim.rosDomainId": 80, "fwSim.worldName": "fw_sim_vscode",
};

async function main() {
  const ext = path.resolve(__dirname, "../../..");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-vscode-"));
  const workspace = path.join(scratch, "workspace");
  fs.mkdirSync(workspace);
  // the world's settings are machine-scoped: they go in the (throwaway) user settings
  const user = path.join(scratch, "ud", "User");
  fs.mkdirSync(user, { recursive: true });
  fs.writeFileSync(path.join(user, "settings.json"), JSON.stringify(SETTINGS, null, 1));
  try {
    await runTests({
      extensionDevelopmentPath: ext,
      extensionTestsPath: path.join(ext, "dist/test/vscode/index.js"),
      cachePath: process.env.VSCODE_TEST_CACHE || path.join(ext, ".vscode-test"),
      extensionTestsEnv: { FW_SIM_REPO: path.resolve(ext, ".."), FW_TEST_GREP: process.env.FW_TEST_GREP ?? "" },
      launchArgs: [workspace, ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), "--disable-extensions",
                   "--user-data-dir", path.join(scratch, "ud"), "--disable-renderer-backgrounding",
                   "--disable-backgrounding-occluded-windows", "--disable-background-timer-throttling",
                   "--disable-features=CalculateNativeWinOcclusion"],
    });
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
