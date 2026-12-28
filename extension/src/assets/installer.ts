// Asset Library installation & management: Git clone, local symlink, archive extract, single-file import,
// scope copy/promote, update, and uninstall. Zero vscode dependencies.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stringify } from "yaml";
import { ASSET_MODEL_SUFFIXES } from "../shared/constants";
import { execProcess } from "../shared/process";
import { type AssetScope, type WorldLibraryDecl } from "../shared/types";
import { effectiveAssetsRoot, projectLibrariesDir, sanitizeId, scopeRootDir } from "./store";

export interface InstallOptions {
  scope: AssetScope;
  worldFolder?: string;
  globalRoot: string;
  name?: string;
  ref?: string;
}

async function runCmd(bin: string, args: string[], cwd?: string): Promise<string> {
  const r = await execProcess(bin, args, { cwd });
  if (r.code !== 0) throw new Error(`${bin} ${args.join(" ")} failed: ${(r.stderr || r.stdout).trim()}`);
  return r.stdout.trim();
}

function inferRepoName(url: string): string {
  const cleaned = url.replace(/\/+$/, "").replace(/\.git$/i, "");
  const base = cleaned.split(/[/:]/).pop() ?? "library";
  return sanitizeId(base);
}

export function ensureLibraryYaml(libDir: string, name: string, extra: Record<string, unknown> = {}): void {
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

/** Where a new library goes: its scope's folder (made when it is not there), under a name no library has yet. */
function newLibrary(rawName: string, opts: InstallOptions): { name: string; dir: string } {
  const name = sanitizeId(opts.name || rawName);
  const root = scopeRootDir(opts.scope, opts.worldFolder, opts.globalRoot);
  fs.mkdirSync(root, { recursive: true });
  const dir = path.join(root, name);
  if (fs.existsSync(dir)) throw new Error(`library '${name}' already exists at ${dir}`);
  return { name, dir };
}

/** Clones a Git repository into the chosen scope: shallow, at `ref` (a branch or tag) or its default branch. */
export async function installFromGit(sourceUrl: string, opts: InstallOptions): Promise<{ name: string; dir: string }> {
  const { name, dir } = newLibrary(inferRepoName(sourceUrl), opts);
  // the URL and the ref can come from someone else's world.yaml: neither is read as an option of git's
  await runCmd("git", ["clone", "--depth", "1", ...(opts.ref ? [`--branch=${opts.ref}`] : []), "--", sourceUrl, dir]);
  ensureLibraryYaml(dir, name, { source: sourceUrl });
  return { name, dir };
}

/** Links an existing local library directory via symlink (ideal for local asset authoring). */
export function linkLocalLibrary(sourceDir: string, opts: InstallOptions): { name: string; dir: string } {
  const absSrc = path.resolve(sourceDir);
  if (!fs.existsSync(absSrc) || !fs.statSync(absSrc).isDirectory()) {
    throw new Error(`local library folder not found: ${absSrc}`);
  }
  const { name, dir } = newLibrary(path.basename(absSrc), opts);
  fs.symlinkSync(absSrc, dir, "dir");
  return { name, dir };
}

/** Installs a library as world.yaml's `libraries:` declares it: a Git source is cloned, a folder linked (a relative
 *  one from the world's folder, as every path in world.yaml). */
export async function installDeclared(
  name: string,
  decl: WorldLibraryDecl,
  worldFolder: string,
  globalRoot: string,
): Promise<{ name: string; dir: string }> {
  const opts = { scope: decl.scope, worldFolder, globalRoot, name, ref: decl.ref };
  return /^(https?:|git@|ssh:|file:)|\.git$/i.test(decl.source)
    ? installFromGit(decl.source, opts)
    : linkLocalLibrary(path.resolve(worldFolder, decl.source), opts);
}

function assertSafeTree(root: string): void {
  const realRoot = fs.realpathSync(root);
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`archive contains unsupported symlink: ${path.relative(root, full)}`);
      }
      if (st.isDirectory()) {
        const real = fs.realpathSync(full);
        if (real !== realRoot && !real.startsWith(`${realRoot}${path.sep}`)) {
          throw new Error(`archive entry escapes extraction directory: ${path.relative(root, full)}`);
        }
        walk(full);
      }
    }
  };
  walk(root);
}

/** Extracts a .zip / .tar.gz / .tgz / .tar archive into the chosen scope. */
export async function installFromArchive(
  archivePath: string,
  opts: InstallOptions,
): Promise<{ name: string; dir: string }> {
  const abs = path.resolve(archivePath);
  if (!fs.existsSync(abs)) throw new Error(`archive not found: ${abs}`);
  const { name, dir } = newLibrary(path.basename(abs).replace(/\.(tar\.gz|tgz|tar|zip)$/i, ""), opts);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-extract-"));
  try {
    if (abs.toLowerCase().endsWith(".zip")) {
      await runCmd("unzip", ["-q", abs, "-d", tmp]);
    } else {
      await runCmd("tar", ["-xf", abs, "-C", tmp]);
    }
    assertSafeTree(tmp);
    const entries = fs.readdirSync(tmp).filter((e) => !e.startsWith(".") && e !== "__MACOSX");
    const src =
      entries.length === 1 && fs.statSync(path.join(tmp, entries[0])).isDirectory() ? path.join(tmp, entries[0]) : tmp;
    fs.cpSync(src, dir, { recursive: true });
    ensureLibraryYaml(dir, name);
    return { name, dir };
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

/** Models that can be made of other files, and of which only what loads them knows. */
export const NAMES_OTHER_FILES = [".urdf", ".xml", ".mjcf", ".usd", ".usda", ".usdc", ".dae"];

function isOutsideDir(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

const MTL_MAP_RE = /^(?:map_\w+|bump|disp|decal|norm|refl)\s+(.+)$/i;

function mtlTextures(mtlPath: string, folder: string): string[] {
  const mtlDir = path.dirname(mtlPath);
  const out: string[] = [];
  for (const raw of fs.readFileSync(mtlPath, "utf8").split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = MTL_MAP_RE.exec(line);
    if (!m) continue;
    // MTL texture options (e.g. -s 1 1 1 -o 0 0 0) precede the texture file path at the end
    const tokens = m[1].trim().split(/\s+/);
    const tex = tokens[tokens.length - 1];
    if (!tex) continue;
    const rel = path.relative(folder, path.resolve(mtlDir, tex));
    if (!isOutsideDir(rel) && fs.existsSync(path.join(folder, rel))) out.push(rel);
  }
  return out;
}

/** The files a model names, relative to it: a .gltf's buffers and textures, an .obj's materials and textures. */
function companionsOf(model: string): string[] {
  const folder = path.dirname(model);
  const there = (f: string): boolean => !isOutsideDir(f) && fs.existsSync(path.join(folder, f));
  const ext = path.extname(model).toLowerCase();
  if (ext === ".obj") {
    const mtls = new Set<string>();
    for (const raw of fs.readFileSync(model, "utf8").split(/\r?\n/)) {
      const m = /^\s*mtllib\s+(.+)$/i.exec(raw.replace(/#.*$/, ""));
      if (!m) continue;
      for (const lib of m[1].trim().split(/\s+/)) {
        const rel = path.relative(folder, path.resolve(folder, lib));
        if (there(rel)) mtls.add(rel);
      }
    }
    const fallback = `${path.basename(model, path.extname(model))}.mtl`;
    if (there(fallback)) mtls.add(fallback);
    const files = new Set<string>(mtls);
    for (const mtl of mtls) {
      for (const tex of mtlTextures(path.join(folder, mtl), folder)) files.add(tex);
    }
    return [...files];
  }
  if (ext !== ".gltf") return [];
  const gltf = JSON.parse(fs.readFileSync(model, "utf8")) as Partial<Record<"buffers" | "images", { uri?: string }[]>>;
  const files = [...(gltf.buffers ?? []), ...(gltf.images ?? [])]
    .flatMap((x) => (x.uri && !x.uri.startsWith("data:") ? [decodeURIComponent(x.uri)] : []))
    .map((f) => path.relative(folder, path.resolve(folder, f)));
  const missing = files.filter((f) => !there(f));
  if (missing.length) throw new Error(`${path.basename(model)} needs ${missing.join(", ")} beside it`);
  return files;
}

/** Makes an asset of a single 3D file as it is, with what it names beside it: its folder, with asset.yaml. */
export function writeModelAsset(
  modelFilePath: string,
  assetDir: string,
  about: { name: string; category?: string },
): string {
  const abs = path.resolve(modelFilePath);
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
    throw new Error(`model file not found: ${abs}`);
  }
  const ext = path.extname(abs).toLowerCase();
  if (!(ASSET_MODEL_SUFFIXES as readonly string[]).includes(ext)) {
    throw new Error(`unsupported model format '${ext}' (supported: ${ASSET_MODEL_SUFFIXES.join(", ")})`);
  }
  const companions = companionsOf(abs);
  fs.mkdirSync(assetDir, { recursive: true });
  const modelFileName = `model${ext}`;
  const destModel = path.join(assetDir, modelFileName);
  fs.copyFileSync(abs, destModel);
  for (const f of companions) {
    fs.mkdirSync(path.dirname(path.join(assetDir, f)), { recursive: true });
    fs.copyFileSync(path.join(path.dirname(abs), f), path.join(assetDir, f));
  }

  fs.writeFileSync(
    path.join(assetDir, "asset.yaml"),
    stringify({
      name: about.name,
      category: about.category || "general",
      tags: [],
      model: modelFileName,
      up_axis: "Z",
      static: true,
      collision: "coacd",
    }),
  );
  return destModel;
}

/** Imports a single 3D file as it is into a managed library folder with asset.yaml, without the authoring tools. */
export function importSingleAsset(
  modelFilePath: string,
  opts: ImportSingleAssetOptions,
): { ref: string; libraryDir: string; assetDir: string; modelPath: string; warnings: string[] } {
  const libName = sanitizeId(opts.libraryName || "local_assets");
  const assetId = sanitizeId(opts.assetId || path.basename(modelFilePath, path.extname(modelFilePath)));
  const libraryDir = path.join(scopeRootDir(opts.scope, opts.worldFolder, opts.globalRoot), libName);
  const assetDir = path.join(libraryDir, "assets", assetId);
  const modelPath = writeModelAsset(modelFilePath, assetDir, { name: assetId, category: opts.category });
  ensureLibraryYaml(libraryDir, libName, { description: "Imported local 3D assets" });
  const suffix = path.extname(modelPath);
  const warnings = NAMES_OTHER_FILES.includes(suffix)
    ? [`a ${suffix} file can be made of others, and only itself was copied: the authoring tools copy those too`]
    : [];
  return { ref: `${libName}/${assetId}`, libraryDir, assetDir, modelPath, warnings };
}

function copyLibraryBetweenScopes(
  libName: string,
  fromScope: AssetScope,
  fromDir: string,
  toScope: AssetScope,
  toDir: string,
): string {
  const src = path.join(fromDir, libName);
  if (!fs.existsSync(src)) throw new Error(`${fromScope} library '${libName}' not found at ${src}`);
  fs.mkdirSync(toDir, { recursive: true });
  const dst = path.join(toDir, libName);
  if (fs.existsSync(dst)) throw new Error(`${toScope} library '${libName}' already exists at ${dst}`);
  fs.cpSync(src, dst, { recursive: true, dereference: true });
  return dst;
}

/** Copies a global library into the current world's project scope (pinning it inside the project). */
export function copyToProject(libName: string, worldFolder: string, globalRoot: string): string {
  return copyLibraryBetweenScopes(
    libName,
    "global",
    effectiveAssetsRoot(globalRoot),
    "project",
    projectLibrariesDir(worldFolder),
  );
}

/** Copies a project library into global scope so other worlds can reuse it. */
export function promoteToGlobal(libName: string, worldFolder: string, globalRoot: string): string {
  return copyLibraryBetweenScopes(
    libName,
    "project",
    projectLibrariesDir(worldFolder),
    "global",
    effectiveAssetsRoot(globalRoot),
  );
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
