// Robots and worlds in the fixed assets folder (assets_dir.ts), each its own git repository with Git LFS for its
// large files: where they come from (clone, import, create), their state, and the git operations the Shared robots
// & worlds section offers. Large files go to LFS without the user setting it up: the filters are set in each
// repository's own .git/config (never ~/.gitconfig) and a new repository gets the default .gitattributes.
// A new folder is made next to its place (a staging folder in the same root) and renamed into it only when it is
// complete, so a failure leaves nothing half made. Nothing here imports vscode.

import * as fs from "node:fs";
import * as path from "node:path";
import { parse } from "yaml";
import { robotsDir, worldsDir } from "./assets_dir";
import { FW_ROBOT_SUPPORTED, FW_WORLD_SUPPORTED, NAME, WORLD_FILE } from "./shared/constants";
import { execProcess } from "./shared/process";
import { defaultWorldText } from "./world/io";

export type AssetKind = "robot" | "world";

export const KINDS: Record<AssetKind, { file: string; key: string; versions: readonly number[] }> = {
  robot: { file: "robot.yaml", key: "fw_robot", versions: FW_ROBOT_SUPPORTED },
  world: { file: WORLD_FILE, key: "fw_world", versions: FW_WORLD_SUPPORTED },
};

/** Large binary files go to LFS; text (yaml, urdf, sdf, usda) stays in git, where it diffs. */
export const LFS_PATTERNS = [
  "usd",
  "usdc",
  "usdz",
  "stl",
  "obj",
  "dae",
  "fbx",
  "ply",
  "glb",
  "bin",
  "png",
  "jpg",
  "jpeg",
  "exr",
  "hdr",
  "dds",
];
export const GITATTRIBUTES = LFS_PATTERNS.map((e) => `*.${e} filter=lfs diff=lfs merge=lfs -text\n`).join("");

/** Staging folders are named so: a listing skips them, a later run removes the ones a crash left behind. */
export const STAGING_PREFIX = ".fw-tmp-";

/** A git or LFS failure, said for a person (the LFS quota, a missing git-lfs, a refused pull). */
export class AssetGitError extends Error {}

export const rootOf = (kind: AssetKind, env: NodeJS.ProcessEnv = process.env): string =>
  kind === "robot" ? robotsDir(env) : worldsDir(env);

// ---------------------------------------------------------------- git

const IDENTITY = ["-c", "user.name=fw", "-c", "user.email=fw@local"];

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  delete env.GIT_LFS_SKIP_SMUDGE; // a clone gets the files, not their 130-byte pointers
  return env;
}

/** Says an LFS quota refusal in words (GitHub Free: 10 GiB of storage and 10 GiB of download a month). */
export function explainGitError(stderr: string): string {
  const s = stderr.trim();
  if (/quota|\b507\b|insufficient storage|bandwidth limit/i.test(s)) {
    return (
      `${s}\nThe Git LFS quota of the remote is used up: GitHub Free has 10 GiB of LFS storage and 10 GiB of ` +
      "LFS download a month (it starts again next month); GitLab Free has 10 GiB per project. A self-hosted " +
      "GitLab, Gitea or Forgejo has no such limit."
    );
  }
  if (/git: 'lfs' is not a git command|git-lfs.*(not found|command not found)/i.test(s)) {
    return `${s}\n${LFS_MISSING}`;
  }
  return s;
}

/** The command as said in an error: without its -c settings. */
const shown = (args: readonly string[]): string[] => args.filter((a, i) => a !== "-c" && args[i - 1] !== "-c");

/** Runs git in `cwd`; rejects with its words (explained) when it fails. */
export async function git(cwd: string, args: readonly string[]): Promise<string> {
  const r = await execProcess("git", args, { cwd, env: gitEnv() });
  if (r.code !== 0) {
    throw new AssetGitError(`git ${shown(args).join(" ")}: ${explainGitError(r.stderr || r.stdout)}`);
  }
  return r.stdout;
}

async function gitOk(cwd: string, args: readonly string[]): Promise<string | undefined> {
  const r = await execProcess("git", args, { cwd, env: gitEnv() });
  return r.code === 0 ? r.stdout.trim() : undefined;
}

const GIT_MISSING = "git is not installed: install it (Ubuntu: sudo apt install git; macOS: xcode-select --install)";
const LFS_MISSING =
  "Git LFS is not installed: install it (Ubuntu: sudo apt install git-lfs; macOS: brew install git-lfs). " +
  "Robots and worlds keep their meshes and textures in LFS.";

/** git and git-lfs are there: every way a robot or world comes in needs both. */
export async function checkTools(): Promise<void> {
  const ok = async (args: string[]) => {
    try {
      return (await execProcess("git", args, { env: gitEnv() })).code === 0;
    } catch {
      return false;
    }
  };
  if (!(await ok(["--version"]))) throw new AssetGitError(GIT_MISSING);
  if (!(await ok(["lfs", "version"]))) throw new AssetGitError(LFS_MISSING);
}

/** The repository's LFS filters in its own .git/config, and the default .gitattributes unless it has one. */
async function setUpLfs(dir: string, attributes: boolean): Promise<void> {
  await git(dir, ["lfs", "install", "--local"]);
  const file = path.join(dir, ".gitattributes");
  if (attributes && !fs.existsSync(file)) fs.writeFileSync(file, GITATTRIBUTES);
}

/** Commits everything, as fw (fw@local) when the user has no git identity. */
async function commitAll(dir: string, message: string): Promise<void> {
  await git(dir, ["add", "-A"]);
  const named = (await gitOk(dir, ["config", "user.name"])) && (await gitOk(dir, ["config", "user.email"]));
  await git(dir, [...(named ? [] : IDENTITY), "commit", "-q", "--allow-empty", "-m", message]);
}

// ---------------------------------------------------------------- the files

/** The name the folder must have: its robot.yaml's (world.yaml's) `name`, after its format version is checked. */
export function readAssetName(kind: AssetKind, folder: string): string {
  const k = KINDS[kind];
  const file = path.join(folder, k.file);
  if (!fs.existsSync(file)) throw new AssetGitError(`${folder} has no ${k.file} at its root: it is not a ${kind}`);
  let doc: unknown;
  try {
    doc = parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new AssetGitError(`${file}: ${(e as Error).message}`);
  }
  const d = (doc ?? {}) as Record<string, unknown>;
  if (!k.versions.includes(d[k.key] as number)) {
    throw new AssetGitError(`${file}: ${k.key} must be ${k.versions.join(" or ")} (it is ${String(d[k.key])})`);
  }
  if (typeof d.name !== "string" || !NAME.test(d.name)) {
    throw new AssetGitError(`${file}: name must be lower-case letters, digits and _ (it is ${String(d.name)})`);
  }
  return d.name;
}

/** Lets others read the files and enter the folders (chmod -R o+rX): the world runs as another user. */
export function openToOthers(dir: string): void {
  const walk = (p: string) => {
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) return;
    const mode = st.mode & 0o7777;
    const want = st.isDirectory() || mode & 0o111 ? mode | 0o005 : mode | 0o004;
    if (want !== mode) fs.chmodSync(p, want);
    if (st.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
  };
  walk(dir);
}

function makeStaging(root: string): string {
  fs.mkdirSync(root, { recursive: true, mode: 0o755 });
  return fs.mkdtempSync(path.join(root, `${STAGING_PREFIX}${process.pid}-`));
}

/** Staging folders of processes that are gone (a crash or a kill in the middle of a clone or import). */
export function removeStaleStaging(root: string): void {
  if (!fs.existsSync(root)) return;
  for (const e of fs.readdirSync(root)) {
    const m = new RegExp(`^${STAGING_PREFIX.replace(/\./g, "\\.")}(\\d+)-`).exec(e);
    if (!m) continue;
    const pid = Number(m[1]);
    let alive = pid === process.pid;
    if (!alive) {
      try {
        process.kill(pid, 0);
        alive = true;
      } catch (err) {
        alive = (err as NodeJS.ErrnoException).code === "EPERM";
      }
    }
    if (!alive) fs.rmSync(path.join(root, e), { recursive: true, force: true });
  }
}

/** Checks the staged folder, opens it to others and renames it into its place; the staging goes on any failure. */
async function settle(kind: AssetKind, root: string, staging: string, made: () => Promise<void>): Promise<string> {
  try {
    await made();
    const name = readAssetName(kind, staging);
    const dest = path.join(root, name);
    if (fs.existsSync(dest)) {
      throw new AssetGitError(
        `there is a ${kind} named ${name} already (${dest}): Fetch or Pull it, or delete it first`,
      );
    }
    openToOthers(staging);
    fs.renameSync(staging, dest);
    return name;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------- where they come from

/** Rejects empty or `-`-prefixed git arguments so user input cannot be interpreted as git flags. */
function assertSafeGitArg(kind: string, value: string): void {
  if (!value || value.startsWith("-")) {
    throw new AssetGitError(`invalid git ${kind} ${JSON.stringify(value)}: must not be empty or start with '-'`);
  }
}

/** Clones `url` (at `ref`: a branch, tag or commit; else the remote's default branch) into the root. */
export async function cloneAsset(
  kind: AssetKind,
  url: string,
  ref = "",
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  assertSafeGitArg("url", url);
  if (ref) assertSafeGitArg("ref", ref);
  await checkTools();
  const root = rootOf(kind, env);
  removeStaleStaging(root);
  const staging = makeStaging(root);
  return settle(kind, root, staging, async () => {
    const lfs = [
      "-c",
      "filter.lfs.process=git-lfs filter-process",
      "-c",
      "filter.lfs.required=true",
      "-c",
      "filter.lfs.clean=git-lfs clean -- %f",
      "-c",
      "filter.lfs.smudge=git-lfs smudge -- %f",
    ];
    await git(root, [...lfs, "clone", "-q", "--no-checkout", "--", url, staging]);
    await setUpLfs(staging, false);
    if (ref) await git(staging, ["checkout", "-q", "-f", ref]);
    else await git(staging, ["checkout", "-q", "-f"]);
  });
}

/** Where `folder` is in a repository of its own (.git a folder), a submodule or worktree (.git a file), or none.
 *  Only the folder's own .git counts: a robot inside a project's repository is not that repository. */
export function ownGit(folder: string): "repo" | "linked" | "none" {
  try {
    return fs.lstatSync(path.join(folder, ".git")).isDirectory() ? "repo" : "linked";
  } catch {
    return "none";
  }
}

/** The repository `folder` is inside of (not its own), if any: a Move takes it out of that repository. */
export async function enclosingRepo(folder: string): Promise<string | undefined> {
  return gitOk(path.dirname(path.resolve(folder)), ["rev-parse", "--show-toplevel"]);
}

/** Copies (or moves) a folder into the root, as a repository: one with none is made one (main, LFS, the first
 *  commit); one of its own comes with its history; a submodule or worktree is cloned into one of its own. A clone
 *  has only what is committed, and the submodule or worktree is its repository's to remove: it stays where it is, a
 *  Move too, and the note says so. */
export async function importAsset(
  kind: AssetKind,
  source: string,
  opts: { move?: boolean } = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ name: string; note?: string }> {
  await checkTools();
  const root = rootOf(kind, env);
  const src = path.resolve(source);
  const name = readAssetName(kind, src);
  const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
  const realSrc = fs.realpathSync(src);
  if (realSrc === realRoot || realSrc.startsWith(realRoot + path.sep)) {
    throw new AssetGitError(`${src} is in the ${kind}s folder already`);
  }
  if (fs.existsSync(path.join(root, name))) {
    throw new AssetGitError(`there is a ${kind} named ${name} already (${path.join(root, name)}): delete it first`);
  }
  removeStaleStaging(root);
  const staging = makeStaging(root);
  const how = ownGit(src);
  const notes: string[] = [];
  const settled = await settle(kind, root, staging, async () => {
    if (how === "linked") {
      fs.rmdirSync(staging);
      await git(root, ["clone", "-q", "--no-hardlinks", "--", src, staging]);
      await setUpLfs(staging, false);
      if (await gitOk(src, ["status", "--porcelain"])) {
        notes.push(`${src} has changes that are not committed: they are not in the import`);
      }
      if (opts.move) {
        notes.push(
          `${src} is a submodule or worktree of another repository, so it was copied, not moved: ` +
            "remove it there (git submodule deinit, git worktree remove)",
        );
      }
      return;
    }
    fs.cpSync(src, staging, { recursive: true, verbatimSymlinks: true });
    if (how === "repo") {
      await setUpLfs(staging, false);
      return;
    }
    await git(staging, ["init", "-q", "-b", "main"]);
    await setUpLfs(staging, true);
    await commitAll(staging, `Initial import of ${name}`);
  });
  if (opts.move && how !== "linked") fs.rmSync(src, { recursive: true, force: true });
  return { name: settled, note: notes.join("; ") || undefined };
}

/** A new world in the worlds folder: the default world.yaml, a repository with LFS, the first commit. */
export async function createWorld(name: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (!NAME.test(name)) throw new AssetGitError(`a world's name is lower-case letters, digits and _ (${name})`);
  await checkTools();
  const root = rootOf("world", env);
  if (fs.existsSync(path.join(root, name))) throw new AssetGitError(`there is a world named ${name} already`);
  removeStaleStaging(root);
  const staging = makeStaging(root);
  return settle("world", root, staging, async () => {
    fs.writeFileSync(path.join(staging, WORLD_FILE), defaultWorldText(name));
    await git(staging, ["init", "-q", "-b", "main"]);
    await setUpLfs(staging, true);
    await commitAll(staging, `Create world ${name}`);
  });
}

// ---------------------------------------------------------------- their state

export interface AssetStatus {
  kind: AssetKind;
  name: string; // the folder's name
  dir: string;
  problem?: string; // robot.yaml / world.yaml wrong, or the folder not named as it says
  repo: boolean; // a git repository
  branch?: string; // undefined: detached
  head?: string; // short SHA
  changes: number; // files changed, not committed
  ahead: number; // commits the upstream does not have
  behind: number;
  upstream?: string;
  remote?: string; // origin's URL; undefined: this copy is the only one
  unpushed: number; // commits no remote has
}

export async function assetStatus(kind: AssetKind, dir: string): Promise<AssetStatus> {
  const s: AssetStatus = {
    kind,
    name: path.basename(dir),
    dir,
    repo: false,
    changes: 0,
    ahead: 0,
    behind: 0,
    unpushed: 0,
  };
  try {
    const name = readAssetName(kind, dir);
    if (name !== s.name) s.problem = `${KINDS[kind].file} names it ${name}: the folder must be named ${name}`;
  } catch (e) {
    s.problem = (e as Error).message;
  }
  if (ownGit(dir) === "none") return s;
  const top = await gitOk(dir, ["rev-parse", "--show-toplevel"]);
  if (!top || fs.realpathSync(top) !== fs.realpathSync(dir)) return s;
  s.repo = true;
  const branch = await gitOk(dir, ["symbolic-ref", "-q", "--short", "HEAD"]);
  s.branch = branch || undefined;
  s.head = await gitOk(dir, ["rev-parse", "--short", "HEAD"]);
  s.changes = ((await gitOk(dir, ["status", "--porcelain"])) ?? "").split("\n").filter(Boolean).length;
  s.remote = (await gitOk(dir, ["remote", "get-url", "origin"])) || undefined;
  s.upstream = (await gitOk(dir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"])) || undefined;
  if (s.upstream) {
    const lr = (await gitOk(dir, ["rev-list", "--left-right", "--count", "HEAD...@{u}"])) ?? "0\t0";
    [s.ahead, s.behind] = lr.split(/\s+/).map(Number);
  }
  if (s.head) s.unpushed = Number((await gitOk(dir, ["rev-list", "--count", "HEAD", "--not", "--remotes"])) ?? 0);
  return s;
}

/** The robots (or worlds) in the root, by name. */
export async function listAssets(kind: AssetKind, env: NodeJS.ProcessEnv = process.env): Promise<AssetStatus[]> {
  const root = rootOf(kind, env);
  if (!fs.existsSync(root)) return [];
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => !e.name.startsWith(".") && (e.isDirectory() || e.isSymbolicLink()))
    .map((e) => path.join(root, e.name))
    .filter((d) => fs.statSync(d, { throwIfNoEntry: false })?.isDirectory())
    .sort();
  return Promise.all(dirs.map((d) => assetStatus(kind, d)));
}

// ---------------------------------------------------------------- git operations

/** Fetches every remote (pruned); the working tree stays as it is. */
export async function fetchAsset(dir: string): Promise<void> {
  await git(dir, ["fetch", "-q", "--all", "--prune", "--tags"]);
}

/** Pulls by fast-forward only: changes not committed, or a history that went another way, refuse it. */
export async function pullAsset(dir: string): Promise<void> {
  if ((await gitOk(dir, ["status", "--porcelain"])) !== "") {
    throw new AssetGitError(`${dir} has changes that are not committed: commit or discard them before a Pull`);
  }
  try {
    await git(dir, ["pull", "-q", "--ff-only"]);
  } catch (e) {
    const m = (e as Error).message;
    if (/Not possible to fast-forward|diverg/i.test(m)) {
      throw new AssetGitError(
        `${dir}: this copy and the remote both have commits the other does not: merge them with git ` +
          "(a Pull here only fast-forwards)",
      );
    }
    throw e;
  }
}

/** Pushes the branch (setting its upstream the first time) and the tags. */
export async function pushAsset(dir: string): Promise<void> {
  const branch = await gitOk(dir, ["symbolic-ref", "-q", "--short", "HEAD"]);
  if (!branch) throw new AssetGitError(`${dir} is not on a branch (a tag or commit is checked out): switch to one`);
  if (!(await gitOk(dir, ["remote", "get-url", "origin"]))) {
    throw new AssetGitError(`${dir} has no remote: set its remote URL first`);
  }
  await git(dir, ["push", "-q", "-u", "origin", branch]);
  await git(dir, ["push", "-q", "origin", "--tags"]);
}

export async function commitAsset(dir: string, message: string): Promise<void> {
  if (!message.trim()) throw new AssetGitError("a commit needs a message");
  if ((await gitOk(dir, ["status", "--porcelain"])) === "") throw new AssetGitError(`${dir} has nothing to commit`);
  await commitAll(dir, message);
}

/** Throws away the changes not committed, new files too (asked twice by the view). */
export async function discardAsset(dir: string): Promise<void> {
  await git(dir, ["reset", "-q", "--hard"]);
  await git(dir, ["clean", "-q", "-fd"]);
}

/** Switches to a branch, tag or commit; `create`: a new branch from here. Refused with changes not committed. */
export async function checkoutAsset(dir: string, ref: string, create = false): Promise<void> {
  assertSafeGitArg("ref", ref);
  if ((await gitOk(dir, ["status", "--porcelain"])) !== "") {
    throw new AssetGitError(`${dir} has changes that are not committed: commit or discard them before switching`);
  }
  await git(dir, create ? ["checkout", "-q", "-b", ref] : ["checkout", "-q", ref]);
}

export interface LogEntry {
  sha: string;
  date: string;
  author: string;
  subject: string;
}

export async function logAsset(dir: string, max = 50): Promise<LogEntry[]> {
  const out = await git(dir, ["log", `-${max}`, "--format=%h%x1f%as%x1f%an%x1f%s"]);
  return out
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [sha, date, author, subject] = l.split("\x1f");
      return { sha, date, author, subject };
    });
}

/** Branches, tags (and the remote's branches) to switch to. */
export async function refsOf(dir: string): Promise<string[]> {
  const out = await git(dir, ["for-each-ref", "--format=%(refname:short)", "refs/heads", "refs/tags", "refs/remotes"]);
  return out.split("\n").filter((r) => r && !r.endsWith("/HEAD"));
}

export async function tagAsset(dir: string, tag: string): Promise<void> {
  assertSafeGitArg("tag", tag);
  await git(dir, ["tag", "--", tag]);
}

/** Sets origin's URL (adds origin when there is none). */
export async function setRemote(dir: string, url: string): Promise<void> {
  assertSafeGitArg("url", url);
  const has = await gitOk(dir, ["remote", "get-url", "origin"]);
  await git(dir, has ? ["remote", "set-url", "origin", "--", url] : ["remote", "add", "--", "origin", url]);
}

/** Asks the remotes what they have now, for a deletion; why they could not be asked, or undefined. */
async function askRemotes(dir: string, timeoutMs: number): Promise<string | undefined> {
  const stop = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<string>((resolve) => {
    timer = setTimeout(() => {
      stop.abort();
      resolve(`no answer in ${timeoutMs / 1000} s`); // not awaited: an ssh that git started can outlive it
    }, timeoutMs);
  });
  const asked = execProcess("git", ["fetch", "-q", "--all", "--prune"], {
    cwd: dir,
    env: gitEnv(),
    signal: stop.signal,
    killSignal: "SIGTERM",
  }).then(
    (r) => (r.code === 0 ? undefined : explainGitError(r.stderr || r.stdout) || `git fetch ended with ${r.code}`),
    (e: Error) => e.message,
  );
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What deleting the folder would lose, checked now: its remotes are asked first, not what the last fetch left. */
export async function checkBeforeDelete(
  kind: AssetKind,
  dir: string,
  inUse: boolean,
  timeoutMs = 20_000,
): Promise<string[]> {
  const before = await assetStatus(kind, dir);
  const why = before.repo && before.remote ? await askRemotes(dir, timeoutMs) : undefined;
  const risks = await deleteRisks(await assetStatus(kind, dir), inUse);
  if (why) risks.push(`its remote could not be asked (${why}): whether it has everything here is not known`);
  return risks;
}

/** What deleting the folder would lose, as of the last fetch: said in the confirmation (empty: nothing). */
export async function deleteRisks(s: AssetStatus, inUse: boolean): Promise<string[]> {
  const out: string[] = [];
  if (inUse) out.push(`the open world uses ${s.name}`);
  if (!s.repo) {
    out.push("it is not a git repository: this folder is its only copy");
    return out;
  }
  if (s.changes) out.push(`${s.changes} changed file(s) not committed`);
  if (!s.remote) out.push("it has no remote: this is its only copy");
  else {
    // The other branches' too, not only what is checked out
    const n = Number((await gitOk(s.dir, ["rev-list", "--count", "HEAD", "--branches", "--not", "--remotes"])) ?? 0);
    if (n || s.unpushed) out.push(`${Math.max(n, s.unpushed)} commit(s) no remote has`);
  }
  const stashes = ((await gitOk(s.dir, ["stash", "list"])) ?? "").split("\n").filter(Boolean).length;
  if (stashes) out.push(`${stashes} stash(es)`);
  return out;
}

/** Deletes a robot's (world's) folder: only a direct child of its root. */
export function deleteAsset(kind: AssetKind, dir: string, env: NodeJS.ProcessEnv = process.env): void {
  const root = rootOf(kind, env);
  if (path.dirname(path.resolve(dir)) !== path.resolve(root) || path.basename(dir).startsWith(".")) {
    throw new AssetGitError(`${dir} is not a ${kind} in ${root}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/** The line next to a robot's (world's) name in the view: where it is and what is not shared yet. */
export function describeAsset(s: AssetStatus): string {
  if (!s.repo) return s.problem ? "not valid · not a git repository" : "not a git repository";
  const parts = [s.branch ?? `detached at ${s.head ?? "?"}`];
  if (s.changes) parts.push(`${s.changes} changed`);
  if (s.ahead) parts.push(`↑${s.ahead}`);
  if (s.behind) parts.push(`↓${s.behind}`);
  if (!s.remote) parts.push("local only");
  else if (!s.upstream && s.unpushed) parts.push(`${s.unpushed} not pushed`);
  if (s.problem) parts.unshift("not valid");
  return parts.join(" · ");
}

/** The hover of a robot's (world's) row: everything the line leaves out. */
export function assetTooltip(s: AssetStatus): string {
  return [
    s.dir,
    s.problem ? `Problem: ${s.problem}` : "",
    s.repo ? `${s.branch ? `Branch ${s.branch}` : "Detached"} at ${s.head ?? "no commit"}` : "Not a git repository",
    s.remote
      ? `Remote: ${s.remote}${s.upstream ? ` (tracks ${s.upstream})` : ""}`
      : s.repo
        ? "No remote: this is its only copy"
        : "",
    s.changes ? `${s.changes} changed file(s) not committed` : "",
    s.ahead || s.behind ? `${s.ahead} commit(s) to push, ${s.behind} to pull` : "",
  ]
    .filter(Boolean)
    .join("\n");
}
