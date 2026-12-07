// Asset Library installation & management: Git clone, local symlink, archive extract, single-file import,
// scope copy/promote, update, and uninstall. Zero vscode dependencies.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stringify } from "yaml";
import { ASSET_MODEL_SUFFIXES } from "../shared/constants";
import { AssetScope } from "../shared/types";
import { effectiveAssetsRoot, projectLibrariesDir, scopeRootDir } from "./store";

export interface InstallOptions {
  scope: AssetScope;
  worldFolder?: string;
  globalRoot: string;
  name?: string;
  ref?: string;
  sparsePaths?: string[];
}

function runCmd(bin: string, args: string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    p.stdout.setEncoding("utf8").on("data", (d: string) => {
      stdout += d;
    });
    p.stderr.setEncoding("utf8").on("data", (d: string) => {
      stderr += d;
    });
    p.on("error", (e) => reject(new Error(`cannot run ${bin}: ${e.message}`)));
    p.on("close", (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`${bin} ${args.join(" ")} failed: ${(stderr || stdout).trim()}`));
    });
  });
}

export function sanitizeId(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/\.git$/i, "")
      .replace(/[^a-z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "") || "asset"
  );
}

function inferRepoName(url: string): string {
  const cleaned = url.replace(/\/+$/, "").replace(/\.git$/i, "");
  const base = cleaned.split(/[/:]/).pop() ?? "library";
  return sanitizeId(base);
}

function ensureLibraryYaml(libDir: string, name: string, extra: Record<string, unknown> = {}): void {
  const file = path.join(libDir, "library.yaml");
  if (!fs.existsSync(file)) {
    fs.writeFileSync(
      file,
      stringify({
        fw_asset_lib: 1,
        name,
        version: "0.1.0",
        tags: [],
        ...extra,
      }),
    );
  }
}

/** Clones a Git repository into the chosen scope (shallow clone by default; optional ref & sparse checkout). */
export async function installFromGit(sourceUrl: string, opts: InstallOptions): Promise<{ name: string; dir: string }> {
  const name = sanitizeId(opts.name || inferRepoName(sourceUrl));
  const root = scopeRootDir(opts.scope, opts.worldFolder, opts.globalRoot);
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, name);
  if (fs.existsSync(target)) {
    throw new Error(`library '${name}' already exists at ${target}`);
  }
  const args = ["clone", "--depth", "1"];
  if (opts.sparsePaths?.length) args.push("--filter=blob:none", "--sparse");
  if (opts.ref) args.push("--branch", opts.ref);
  args.push(sourceUrl, target);
  await runCmd("git", args);
  if (opts.sparsePaths?.length) {
    await runCmd("git", ["sparse-checkout", "set", ...opts.sparsePaths], target);
  }
  ensureLibraryYaml(target, name, { source: sourceUrl });
  return { name, dir: target };
}

/** Links an existing local library directory via symlink (ideal for local asset authoring). */
export function linkLocalLibrary(sourceDir: string, opts: InstallOptions): { name: string; dir: string } {
  const absSrc = path.resolve(sourceDir);
  if (!fs.existsSync(absSrc) || !fs.statSync(absSrc).isDirectory()) {
    throw new Error(`local library folder not found: ${absSrc}`);
  }
  const name = sanitizeId(opts.name || path.basename(absSrc));
  const root = scopeRootDir(opts.scope, opts.worldFolder, opts.globalRoot);
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, name);
  if (fs.existsSync(target)) {
    throw new Error(`library '${name}' already exists at ${target}`);
  }
  fs.symlinkSync(absSrc, target, "dir");
  return { name, dir: target };
}

/** Extracts a .zip / .tar.gz / .tgz / .tar archive into the chosen scope. */
export async function installFromArchive(
  archivePath: string,
  opts: InstallOptions,
): Promise<{ name: string; dir: string }> {
  const abs = path.resolve(archivePath);
  if (!fs.existsSync(abs)) throw new Error(`archive not found: ${abs}`);
  const baseName = path.basename(abs).replace(/\.(tar\.gz|tgz|tar|zip)$/i, "");
  const name = sanitizeId(opts.name || baseName);
  const root = scopeRootDir(opts.scope, opts.worldFolder, opts.globalRoot);
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, name);
  if (fs.existsSync(target)) throw new Error(`library '${name}' already exists at ${target}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-extract-"));
  try {
    if (abs.toLowerCase().endsWith(".zip")) {
      await runCmd("unzip", ["-q", abs, "-d", tmp]);
    } else {
      await runCmd("tar", ["-xf", abs, "-C", tmp]);
    }
    const entries = fs.readdirSync(tmp).filter((e) => !e.startsWith(".") && e !== "__MACOSX");
    const src =
      entries.length === 1 && fs.statSync(path.join(tmp, entries[0])).isDirectory() ? path.join(tmp, entries[0]) : tmp;
    fs.cpSync(src, target, { recursive: true });
    ensureLibraryYaml(target, name);
    return { name, dir: target };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export interface ImportSingleAssetOptions {
  scope: AssetScope;
  worldFolder?: string;
  globalRoot: string;
  libraryName?: string;
  assetId?: string;
  category?: string;
}

/** Imports a single 3D file (.glb/.obj/.stl/.usd/.urdf/.xml) into a managed library folder with asset.yaml. */
export function importSingleAsset(
  modelFilePath: string,
  opts: ImportSingleAssetOptions,
): { ref: string; libraryDir: string; assetDir: string; modelPath: string } {
  const abs = path.resolve(modelFilePath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`model file not found: ${abs}`);
  }
  const ext = path.extname(abs).toLowerCase();
  if (!(ASSET_MODEL_SUFFIXES as readonly string[]).includes(ext)) {
    throw new Error(`unsupported model format '${ext}' (supported: ${ASSET_MODEL_SUFFIXES.join(", ")})`);
  }
  const libName = sanitizeId(opts.libraryName || "local_assets");
  const assetId = sanitizeId(opts.assetId || path.basename(abs, ext));
  const root = scopeRootDir(opts.scope, opts.worldFolder, opts.globalRoot);
  const libraryDir = path.join(root, libName);
  const assetDir = path.join(libraryDir, "assets", assetId);
  fs.mkdirSync(assetDir, { recursive: true });
  ensureLibraryYaml(libraryDir, libName, { description: "Imported local 3D assets" });

  const modelFileName = `model${ext}`;
  const destModel = path.join(assetDir, modelFileName);
  fs.copyFileSync(abs, destModel);
  // Copy companion .mtl next to .obj if present
  if (ext === ".obj") {
    const mtl = abs.slice(0, -4) + ".mtl";
    if (fs.existsSync(mtl)) fs.copyFileSync(mtl, path.join(assetDir, path.basename(mtl)));
  }

  fs.writeFileSync(
    path.join(assetDir, "asset.yaml"),
    stringify({
      name: assetId,
      category: opts.category || "general",
      tags: [],
      model: modelFileName,
      up_axis: "Z",
      static: true,
      collision: "coacd",
    }),
  );
  return { ref: `${libName}/${assetId}`, libraryDir, assetDir, modelPath: destModel };
}

/** Copies a global library into the current world's project scope (pinning it inside the project). */
export function copyToProject(libName: string, worldFolder: string, globalRoot: string): string {
  const src = path.join(effectiveAssetsRoot(globalRoot), libName);
  if (!fs.existsSync(src)) throw new Error(`global library '${libName}' not found at ${src}`);
  const dstDir = projectLibrariesDir(worldFolder);
  fs.mkdirSync(dstDir, { recursive: true });
  const dst = path.join(dstDir, libName);
  if (fs.existsSync(dst)) throw new Error(`project library '${libName}' already exists at ${dst}`);
  fs.cpSync(src, dst, { recursive: true, dereference: true });
  return dst;
}

/** Copies a project library into global scope so other worlds can reuse it. */
export function promoteToGlobal(libName: string, worldFolder: string, globalRoot: string): string {
  const src = path.join(projectLibrariesDir(worldFolder), libName);
  if (!fs.existsSync(src)) throw new Error(`project library '${libName}' not found at ${src}`);
  const dstDir = effectiveAssetsRoot(globalRoot);
  fs.mkdirSync(dstDir, { recursive: true });
  const dst = path.join(dstDir, libName);
  if (fs.existsSync(dst)) throw new Error(`global library '${libName}' already exists at ${dst}`);
  fs.cpSync(src, dst, { recursive: true, dereference: true });
  return dst;
}

/** Pulls latest changes for a Git-backed library. */
export async function updateGitLibrary(libDir: string): Promise<string> {
  if (!fs.existsSync(path.join(libDir, ".git"))) {
    throw new Error(`${libDir} is not a Git repository`);
  }
  return runCmd("git", ["pull", "--ff-only"], libDir);
}

/** Removes an installed library directory or symlink. */
export function uninstallLibrary(libDir: string): void {
  if (!fs.existsSync(libDir)) return;
  const st = fs.lstatSync(libDir);
  if (st.isSymbolicLink()) fs.unlinkSync(libDir);
  else fs.rmSync(libDir, { recursive: true, force: true });
}
