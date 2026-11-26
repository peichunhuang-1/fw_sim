// The extension host bundle, the unit tests, and a copy of the world server (mounted into the container)
import * as esbuild from "esbuild";
import { cpSync, rmSync } from "node:fs";

const node = { bundle: true, platform: "node", format: "cjs", target: "node18", external: ["vscode"], sourcemap: true };
await esbuild.build({ ...node, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js" });
await esbuild.build({ ...node, entryPoints: ["test/unit.test.ts", "test/robot_yaml.test.ts"], outdir: "dist/test" });
rmSync("dist/world", { recursive: true, force: true });
cpSync("../world", "dist/world", { recursive: true, filter: (p) => !p.includes("__pycache__") });
