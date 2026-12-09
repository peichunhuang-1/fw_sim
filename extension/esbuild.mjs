// The extension host bundle, the unit tests, a copy of the world server (mounted into the container) and the backend images' Dockerfiles
import * as esbuild from "esbuild";
import { cpSync, rmSync } from "node:fs";

const node = { bundle: true, platform: "node", format: "cjs", target: "node18", external: ["vscode"], sourcemap: true };
await esbuild.build({ ...node, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js" });
await esbuild.build({ ...node, entryPoints: ["test/unit.test.ts", "test/robot_yaml.test.ts", "test/world_file.test.ts", "test/rtsp.test.ts", "test/auto_pause.test.ts", "test/runtime.test.ts", "test/env_manager.test.ts", "test/assets.test.ts", "test/editor.test.ts", "test/mock_e2e.test.ts", "test/mujoco_e2e.test.ts"], outdir: "dist/test" });
// the tests in a real VS Code (tests/test_vscode.sh): the runner, and the suite VS Code loads
await esbuild.build({ ...node, entryPoints: ["test/vscode/run.ts", "test/vscode/index.ts", "test/vscode/world.test.ts"], outdir: "dist/test/vscode" });
// the end-to-end run of the controller without VS Code: "vscode" is a stand-in (npm run e2e)
await esbuild.build({ ...node, external: [], alias: { vscode: "./test/vscode_stub.ts" }, entryPoints: ["test/e2e.ts"], outfile: "dist/test/e2e.js" });
rmSync("dist/world", { recursive: true, force: true });
cpSync("../world", "dist/world", { recursive: true, filter: (p) => !p.includes("__pycache__") });
// the MuJoCo / Genesis images' Dockerfiles: the extension builds them on Prepare, with dist/world as the context
rmSync("dist/docker", { recursive: true, force: true });
for (const kind of ["mujoco", "genesis"]) cpSync(`../docker/Dockerfile.${kind}`, `dist/docker/Dockerfile.${kind}`);
