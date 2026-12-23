// The assets engine (asset_repos.ts) against local repositories: a scratch FW_ASSETS_DIR, a bare remote with LFS
// (a local bare repository serves LFS objects through git-lfs's own file transport). Needs git and git-lfs: without
// git-lfs every test is skipped, said once (CI has it; locally: sudo apt install git-lfs).

import { execFileSync } from "node:child_process";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import {
  assetStatus,
  checkBeforeDelete,
  checkoutAsset,
  cloneAsset,
  commitAsset,
  createWorld,
  describeAsset,
  assetTooltip,
  deleteAsset,
  deleteRisks,
  discardAsset,
  explainGitError,
  fetchAsset,
  GITATTRIBUTES,
  importAsset,
  listAssets,
  logAsset,
  pullAsset,
  pushAsset,
  removeStaleStaging,
  setRemote,
  STAGING_PREFIX,
  tagAsset,
} from "../src/asset_repos";

let lfs = true;
try {
  execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
} catch {
  lfs = false;
  console.log("# git-lfs is not installed: the assets engine's tests are skipped");
}
const it = (name: string, f: () => Promise<void>) => void test(name, { skip: !lfs }, f);

const MESH = Buffer.from("solid mesh\n" + "x".repeat(4096) + "\nendsolid\n");

function scratch() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "fw-assets-"));
  const env = { ...process.env, FW_ASSETS_DIR: path.join(base, "assets") };
  const g = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
  const robot = (dir: string, name: string) => {
    fs.mkdirSync(path.join(dir, "meshes"), { recursive: true });
    fs.writeFileSync(path.join(dir, "robot.yaml"), `fw_robot: 1\nname: ${name}\n`);
    fs.writeFileSync(path.join(dir, "meshes", "base.stl"), MESH);
    return dir;
  };
  const done = () => fs.rmSync(base, { recursive: true, force: true });
  return { base, env, g, robot, done, robots: path.join(base, "assets", "robots") };
}

it("import a folder with no git: a repository on main, LFS for the mesh, the first commit, open to others", async () => {
  const s = scratch();
  try {
    const src = s.robot(path.join(s.base, "src", "rover"), "rover");
    fs.chmodSync(path.join(src, "meshes", "base.stl"), 0o600);
    const { name } = await importAsset("robot", src, {}, s.env);
    const dir = path.join(s.robots, name);
    assert.equal(name, "rover");
    assert.ok(fs.existsSync(src), "Copy keeps the source");
    assert.equal(fs.readFileSync(path.join(dir, ".gitattributes"), "utf8"), GITATTRIBUTES);
    assert.equal(s.g(dir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
    assert.match(s.g(dir, "log", "--format=%s"), /^Initial import of rover$/);
    assert.match(s.g(dir, "config", "--local", "filter.lfs.smudge"), /git-lfs smudge/);
    assert.match(s.g(dir, "lfs", "ls-files", "-n"), /meshes\/base\.stl/);
    assert.equal(fs.statSync(path.join(dir, "meshes", "base.stl")).mode & 0o004, 0o004, "o+r");
    assert.equal(fs.statSync(path.join(dir, "meshes")).mode & 0o005, 0o005, "o+rx");
    assert.deepEqual(
      fs.readdirSync(s.robots).filter((e) => e.startsWith(STAGING_PREFIX)),
      [],
      "no staging left",
    );
    const [st] = await listAssets("robot", s.env);
    assert.deepEqual(
      [st.name, st.repo, st.branch, st.changes, st.remote, st.unpushed, st.problem],
      ["rover", true, "main", 0, undefined, 1, undefined],
    );
    assert.deepEqual(await deleteRisks(st, false), ["it has no remote: this is its only copy"]);
  } finally {
    s.done();
  }
});

it("import refuses: a name taken, a folder in the root, a wrong robot.yaml; Move takes the source away", async () => {
  const s = scratch();
  try {
    await importAsset("robot", s.robot(path.join(s.base, "a", "rover"), "rover"), {}, s.env);
    await assert.rejects(importAsset("robot", s.robot(path.join(s.base, "b", "rover"), "rover"), {}, s.env), /already/);
    await assert.rejects(importAsset("robot", path.join(s.robots, "rover"), {}, s.env), /in the robots folder already/);
    const bad = path.join(s.base, "bad");
    fs.mkdirSync(bad);
    fs.writeFileSync(path.join(bad, "robot.yaml"), "fw_robot: 1\nname: Bad-Name\n");
    await assert.rejects(importAsset("robot", bad, {}, s.env), /name must be/);
    fs.writeFileSync(path.join(bad, "robot.yaml"), "fw_robot: 9\nname: bad\n");
    await assert.rejects(importAsset("robot", bad, {}, s.env), /fw_robot must be 1 or 2/);
    const moved = s.robot(path.join(s.base, "c", "arm"), "arm");
    await importAsset("robot", moved, { move: true }, s.env);
    assert.ok(!fs.existsSync(moved) && fs.existsSync(path.join(s.robots, "arm", "robot.yaml")));
    assert.deepEqual(
      fs.readdirSync(s.robots).filter((e) => e.startsWith(".")),
      [],
      "refusals leave no staging",
    );
  } finally {
    s.done();
  }
});

it("import a repository of its own keeps its history; a robot in a project's repository is not that repository", async () => {
  const s = scratch();
  try {
    const own = s.robot(path.join(s.base, "own", "rover"), "rover");
    s.g(own, "init", "-q", "-b", "dev");
    s.g(own, "add", "-A");
    s.g(own, "commit", "-q", "-m", "mine");
    s.g(own, "tag", "v1");
    await importAsset("robot", own, {}, s.env);
    const dir = path.join(s.robots, "rover");
    assert.equal(s.g(dir, "log", "--format=%s"), "mine");
    assert.equal(s.g(dir, "rev-parse", "--abbrev-ref", "HEAD"), "dev");
    assert.equal(s.g(dir, "tag"), "v1");

    const project = path.join(s.base, "project");
    s.robot(path.join(project, "robots", "arm"), "arm");
    s.g(project, "init", "-q");
    s.g(project, "add", "-A");
    s.g(project, "commit", "-q", "-m", "project");
    await importAsset("robot", path.join(project, "robots", "arm"), {}, s.env);
    assert.match(s.g(path.join(s.robots, "arm"), "log", "--format=%s"), /^Initial import of arm$/);
  } finally {
    s.done();
  }
});

it("import a worktree (.git a file): cloned into a repository of its own; what is not committed is said", async () => {
  const s = scratch();
  try {
    const main = s.robot(path.join(s.base, "main"), "rover");
    s.g(main, "init", "-q", "-b", "main");
    s.g(main, "add", "-A");
    s.g(main, "commit", "-q", "-m", "c1");
    const wt = path.join(s.base, "wt", "rover");
    s.g(main, "worktree", "add", "-q", "-b", "side", wt);
    fs.writeFileSync(path.join(wt, "notes.txt"), "not committed");
    const r = await importAsset("robot", wt, {}, s.env);
    const dir = path.join(s.robots, "rover");
    assert.ok(fs.lstatSync(path.join(dir, ".git")).isDirectory(), "self-contained");
    assert.ok(!fs.existsSync(path.join(dir, "notes.txt")));
    assert.match(r.note ?? "", /not committed/);

    // moved: the worktree is the other repository's to remove, and its changes are nowhere else
    deleteAsset("robot", dir, s.env);
    const m = await importAsset("robot", wt, { move: true }, s.env);
    assert.equal(fs.readFileSync(path.join(wt, "notes.txt"), "utf8"), "not committed");
    assert.match(m.note ?? "", /copied, not moved.*git worktree remove/);
    assert.match(s.g(main, "worktree", "list"), /wt\/rover/);
  } finally {
    s.done();
  }
});

it("clone from a remote: the meshes are files, not LFS pointers; a branch, tag or commit; a name taken", async () => {
  const s = scratch();
  try {
    const remote = path.join(s.base, "remote.git");
    s.g(s.base, "init", "-q", "--bare", "-b", "main", remote);
    const src = s.robot(path.join(s.base, "src", "rover"), "rover");
    await importAsset("robot", src, {}, s.env);
    const dir = path.join(s.robots, "rover");
    await setRemote(dir, remote);
    await tagAsset(dir, "v1");
    await pushAsset(dir);
    deleteAsset("robot", dir, s.env);

    await cloneAsset("robot", remote, "", s.env);
    assert.deepEqual(fs.readFileSync(path.join(dir, "meshes", "base.stl")), MESH, "the mesh, smudged");
    assert.match(s.g(dir, "config", "--local", "filter.lfs.process"), /git-lfs filter-process/);
    await assert.rejects(cloneAsset("robot", remote, "", s.env), /named rover already/);
    deleteAsset("robot", dir, s.env);
    await cloneAsset("robot", remote, "v1", s.env);
    assert.equal(s.g(dir, "describe", "--tags"), "v1");
    assert.equal((await assetStatus("robot", dir)).branch, undefined, "a tag: detached");
    assert.deepEqual(fs.readFileSync(path.join(dir, "meshes", "base.stl")), MESH);
    await assert.rejects(cloneAsset("robot", path.join(s.base, "nothing.git"), "", s.env), /git clone/);
    assert.deepEqual(fs.readdirSync(s.robots), ["rover"], "a failed clone leaves no staging");
  } finally {
    s.done();
  }
});

it("commit, push, fetch and fast-forward pull; a pull refused with changes or a history that went another way", async () => {
  const s = scratch();
  try {
    const remote = path.join(s.base, "remote.git");
    s.g(s.base, "init", "-q", "--bare", "-b", "main", remote);
    await importAsset("robot", s.robot(path.join(s.base, "src", "rover"), "rover"), {}, s.env);
    const a = path.join(s.robots, "rover");
    await setRemote(a, remote);
    await pushAsset(a);
    const other = path.join(s.base, "other");
    s.g(s.base, "clone", "-q", remote, other);

    fs.appendFileSync(path.join(other, "robot.yaml"), "# from elsewhere\n");
    s.g(other, "commit", "-q", "-am", "elsewhere");
    s.g(other, "push", "-q");
    await fetchAsset(a);
    let st = await assetStatus("robot", a);
    assert.deepEqual([st.ahead, st.behind, st.upstream], [0, 1, "origin/main"]);
    fs.writeFileSync(path.join(a, "scratch.txt"), "x");
    await assert.rejects(pullAsset(a), /not committed/);
    await discardAsset(a);
    assert.ok(!fs.existsSync(path.join(a, "scratch.txt")), "discard removes new files too");
    await pullAsset(a);
    assert.match(fs.readFileSync(path.join(a, "robot.yaml"), "utf8"), /from elsewhere/);

    fs.appendFileSync(path.join(a, "robot.yaml"), "# here\n");
    await commitAsset(a, "here");
    await assert.rejects(commitAsset(a, "again"), /nothing to commit/);
    fs.appendFileSync(path.join(other, "robot.yaml"), "# there\n");
    s.g(other, "commit", "-q", "-am", "there");
    s.g(other, "push", "-q");
    await fetchAsset(a);
    await assert.rejects(pullAsset(a), /both have commits/);
    st = await assetStatus("robot", a);
    assert.deepEqual([st.ahead, st.behind, st.unpushed], [1, 1, 1]);
    assert.deepEqual(await deleteRisks(st, true), ["the open world uses rover", "1 commit(s) no remote has"]);
    assert.deepEqual(
      (await logAsset(a)).map((e) => e.subject),
      ["here", "elsewhere", "Initial import of rover"],
    );
  } finally {
    s.done();
  }
});

it("before a deletion the remote is asked: what it lost since the last fetch, other branches, stashes, no answer", async () => {
  const s = scratch();
  try {
    await importAsset("robot", s.robot(path.join(s.base, "src", "rover"), "rover"), {}, s.env);
    const a = path.join(s.robots, "rover");
    const check = (ms?: number) => checkBeforeDelete("robot", a, false, ms);
    assert.deepEqual(await check(), ["it has no remote: this is its only copy"]);

    const bare = path.join(s.base, "remote.git");
    s.g(s.base, "init", "-q", "--bare", "-b", "main", bare);
    await setRemote(a, bare);
    await pushAsset(a);
    assert.deepEqual(await check(), [], "the remote has it all: nothing more to ask");

    // The remote's branch deleted elsewhere: what the last fetch left still says it is there
    s.g(bare, "update-ref", "-d", "refs/heads/main");
    assert.deepEqual(await deleteRisks(await assetStatus("robot", a), false), []);
    assert.deepEqual(await check(), ["1 commit(s) no remote has"]);
    await pushAsset(a);

    // A commit on a branch that is not checked out, and a stash
    s.g(a, "checkout", "-q", "-b", "try");
    fs.appendFileSync(path.join(a, "robot.yaml"), "# try\n");
    await commitAsset(a, "try");
    s.g(a, "checkout", "-q", "main");
    fs.appendFileSync(path.join(a, "robot.yaml"), "# stashed\n");
    s.g(a, "stash", "-q");
    assert.deepEqual(await check(), ["1 commit(s) no remote has", "1 stash(es)"]);
    s.g(a, "stash", "drop", "-q");
    s.g(a, "branch", "-q", "-D", "try");
    assert.deepEqual(await check(), []);

    // A remote that is gone, and one that never answers
    fs.renameSync(bare, `${bare}.gone`);
    assert.match((await check()).join(), /^its remote could not be asked \(.*not known$/s);
    s.g(a, "config", "core.sshCommand", "sleep 5 #");
    await setRemote(a, "ssh://nobody@127.0.0.1/rover.git");
    const t0 = Date.now();
    assert.match((await check(300)).join(), /no answer in 0\.3 s/);
    assert.ok(Date.now() - t0 < 4000, "does not wait for what git started");
    assert.ok(fs.existsSync(path.join(a, "robot.yaml")), "checking deletes nothing");
  } finally {
    s.done();
  }
});

it("switch: a new branch, a tag; refused with changes; push needs a branch and a remote", async () => {
  const s = scratch();
  try {
    await importAsset("robot", s.robot(path.join(s.base, "src", "rover"), "rover"), {}, s.env);
    const a = path.join(s.robots, "rover");
    await assert.rejects(pushAsset(a), /no remote/);
    await tagAsset(a, "v1");
    await checkoutAsset(a, "feature", true);
    assert.equal((await assetStatus("robot", a)).branch, "feature");
    fs.writeFileSync(path.join(a, "x.txt"), "x");
    await assert.rejects(checkoutAsset(a, "main"), /not committed/);
    await discardAsset(a);
    await checkoutAsset(a, "v1");
    await assert.rejects(pushAsset(a), /not on a branch/);
  } finally {
    s.done();
  }
});

it("create a world: worlds/<name> with the default world.yaml, a repository with LFS; a folder misnamed is a problem", async () => {
  const s = scratch();
  try {
    assert.equal(await createWorld("yard", s.env), "yard");
    const dir = path.join(s.base, "assets", "worlds", "yard");
    assert.match(fs.readFileSync(path.join(dir, "world.yaml"), "utf8"), /^name: yard$/m);
    assert.equal(fs.readFileSync(path.join(dir, ".gitattributes"), "utf8"), GITATTRIBUTES);
    await assert.rejects(createWorld("yard", s.env), /already/);
    await assert.rejects(createWorld("Yard", s.env), /lower-case/);
    fs.renameSync(dir, path.join(s.base, "assets", "worlds", "garden"));
    const [st] = await listAssets("world", s.env);
    assert.match(st.problem ?? "", /must be named yard/);
    assert.throws(() => deleteAsset("world", path.join(s.base, "assets"), s.env), /is not a world/);
  } finally {
    s.done();
  }
});

it("staging left by a process that is gone is removed; a live one's is kept", async () => {
  const s = scratch();
  try {
    fs.mkdirSync(s.robots, { recursive: true });
    const dead = path.join(s.robots, `${STAGING_PREFIX}999999999-abc`);
    const live = path.join(s.robots, `${STAGING_PREFIX}${process.pid}-abc`);
    fs.mkdirSync(dead);
    fs.mkdirSync(live);
    removeStaleStaging(s.robots);
    assert.ok(!fs.existsSync(dead) && fs.existsSync(live));
    assert.deepEqual(await listAssets("robot", s.env), [], "staging is not a robot");
  } finally {
    s.done();
  }
});

test("an LFS quota refusal is said in words", () => {
  assert.match(
    explainGitError(
      "batch response: This repository is over its data quota. Account responsible for LFS bandwidth should purchase more data packs to restore access.",
    ),
    /10 GiB/,
  );
  assert.match(explainGitError("error: LFS: Repository or object not found (507: Insufficient Storage)"), /quota/);
  assert.equal(explainGitError("fatal: repository not found"), "fatal: repository not found");
});

test("a row's line: branch or detached, changes, ahead and behind, local only, not valid", () => {
  const base = {
    kind: "robot" as const,
    name: "rover",
    dir: "/r/rover",
    repo: true,
    changes: 0,
    ahead: 0,
    behind: 0,
    unpushed: 0,
  };
  assert.equal(describeAsset({ ...base, branch: "main", head: "abc", remote: "u", upstream: "origin/main" }), "main");
  assert.equal(
    describeAsset({
      ...base,
      branch: "main",
      head: "abc",
      changes: 2,
      ahead: 1,
      behind: 3,
      remote: "u",
      upstream: "origin/main",
    }),
    "main · 2 changed · ↑1 · ↓3",
  );
  assert.equal(describeAsset({ ...base, head: "abc" }), "detached at abc · local only");
  assert.equal(describeAsset({ ...base, branch: "dev", head: "a", remote: "u", unpushed: 2 }), "dev · 2 not pushed");
  assert.equal(describeAsset({ ...base, repo: false, problem: "x" }), "not valid · not a git repository");
  assert.equal(
    describeAsset({ ...base, branch: "main", head: "a", remote: "u", upstream: "o/m", problem: "x" }),
    "not valid · main",
  );
  assert.match(assetTooltip({ ...base, branch: "main", head: "a" }), /No remote: this is its only copy/);
});
