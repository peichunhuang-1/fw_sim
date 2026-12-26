// The extension host bundle, browser webview bundles, unit tests, a copy of the world server, and backend Dockerfiles.
import * as esbuild from "esbuild";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { writeNotices } from "./notices.mjs";

// Build the three browser-targeted webview scripts first, write to dist/webview/*.js,
// and expose their compiled IIFE code to Node bundles via virtual `webview:*` modules.
const webviewEntries = {
  editor: "src/webview/editor/main.ts",
  viewer: "src/webview/viewer/main.ts",
  import: "src/webview/import/main.ts",
};
const webviewCode = new Map();
const shipped = []; // the metafiles of what the .vsix holds (dist/THIRD_PARTY_NOTICES.txt)
mkdirSync("dist/webview", { recursive: true });
for (const [name, entry] of Object.entries(webviewEntries)) {
  const res = await esbuild.build({
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    entryPoints: [entry],
    minifyWhitespace: true, // three.js is large, and the page goes to the user's computer whole; names stay to be read
    write: false,
    metafile: true,
  });
  shipped.push(res.metafile);
  const text = res.outputFiles[0].text;
  webviewCode.set(`webview:${name}`, text);
  writeFileSync(`dist/webview/${name}.js`, text);
}

const webviewPlugin = {
  name: "webview-bundles",
  setup(build) {
    build.onResolve({ filter: /^webview:/ }, (args) => ({ path: args.path, namespace: "webview-bundle" }));
    build.onLoad({ filter: /.*/, namespace: "webview-bundle" }, (args) => ({
      contents: webviewCode.get(args.path) ?? "",
      loader: "text",
    }));
  },
};

const node = {
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["vscode"],
  sourcemap: true,
  plugins: [webviewPlugin],
};
const extension = await esbuild.build({
  ...node,
  metafile: true,
  entryPoints: ["src/extension.ts"],
  outfile: "dist/extension.js",
});
shipped.push(extension.metafile);
// The tests in plain node: `npm test` runs every *.test.ts, the end-to-end ones and the benchmark run by name
// (package.json). What imports "vscode" gets a stand-in for it.
rmSync("dist/test", { recursive: true, force: true }); // a test whose source is gone would still run
await esbuild.build({
  ...node,
  external: [],
  alias: { vscode: "./test/vscode_stub.ts" },
  entryPoints: ["test/*.test.ts", "test/backend_e2e.ts", "test/bench.ts", "test/e2e.ts"],
  outdir: "dist/test",
});
// the tests in a real VS Code (tests/test_vscode.sh): the runner, and the suite VS Code loads
await esbuild.build({
  ...node,
  entryPoints: [
    "test/vscode/run.ts",
    "test/vscode/index.ts",
    "test/vscode/world.test.ts",
    "test/vscode/windows.test.ts",
  ],
  outdir: "dist/test/vscode",
});
// the pages in a real browser: Playwright's tests, and Bombadil's random use of one (test/ui)
await esbuild.build({
  ...node,
  external: ["@playwright/test"],
  alias: { vscode: "./test/vscode_stub.ts" },
  entryPoints: ["test/ui/*.spec.ts", "test/ui/explore.ts"],
  outdir: "dist/test/ui",
});
// worldc: the extension's world.yaml and asset reading for the fw-sim CLI / MCP server (world/fw_world/authoring/worldc.py)
const worldc = await esbuild.build({
  ...node,
  metafile: true,
  sourcemap: false,
  entryPoints: ["src/cli/worldc.ts"],
  outfile: "../world/fw_world/authoring/worldc.cjs",
});
shipped.push(worldc.metafile);
// three.js has a copy of fflate for its loader of USD
writeNotices(shipped, "dist/THIRD_PARTY_NOTICES.txt", ["node_modules/fflate"]);
rmSync("dist/world", { recursive: true, force: true });
cpSync("../world", "dist/world", { recursive: true, filter: (p) => !p.includes("__pycache__") });
// the rules the fw-sim CLI / MCP server serves (fw-sim spec): spec/ next to the authoring tools
cpSync("../spec", "dist/world/fw_world/authoring/spec", { recursive: true });
// the MuJoCo / Genesis images' Dockerfiles: the extension builds them on Prepare, with dist/world as the context
rmSync("dist/docker", { recursive: true, force: true });
for (const kind of ["mujoco", "genesis"]) cpSync(`../docker/Dockerfile.${kind}`, `dist/docker/Dockerfile.${kind}`);
