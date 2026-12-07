// The extension's own world lifecycle, end to end, without the VS Code UI: WorldController (docker,
// control channel), Robots (world.yaml's robots) and world.yaml against a real Isaac world of its own.
//   npm run e2e         (container fw_sim_e2e, control port 47813, ROS_DOMAIN_ID 79: never the user's world)
// Steps, on a scratch robots root (fwSim.robotsRoot; never the user's own), a scratch world folder and scratch folders
// outside the root: with no folder, or a folder without world.yaml, Start is refused (a WorldProblem); a default
// world.yaml made; with no root set, Start and import are refused (a RootProblem); with a root that is not there, Start
// is refused; an unreadable robot is refused; root/rover imported while the world is stopped (written to world.yaml,
// placed when it starts); start (a GPU crash at boot starts it once more; the root read-only at /robots, the world's
// folder read-only at /scene, the container labelled with it, /tmp/fw_sim the world's own); an import while the world
// runs is refused until it is paused (a PauseProblem); root/rover_c as r2, paused, built after the resume; Reload
// places an edit of robot.yaml (paused); a folder in the root not named as its robot, a folder outside the root, a
// second checkout of rover are refused; the root changed while the world runs: refused until a restart; a box written
// into world.yaml while paused is placed, and taken out again; a world.yaml robot the root does not have stops a Start;
// stop, start (world.yaml's robots placed again where they stand in it); reset; remove both; another folder's world
// running is not attached to; the list remembered before world.yaml is moved into it; the views (world.yaml's, a
// robot's camera, one added while the world runs) stream over RTSP and close. Not here: the dialogs, the panels.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Memento, settings } from "./vscode_stub";
import { Robots } from "../src/robots";
import { WorldController, WorldProblem } from "../src/world_controller";
import { RootProblem } from "../src/docker";
import { defaultWorldText, loadWorld, setEntry, WORLD_FILE } from "../src/world_file";
import { AccessUnit, RtspClient } from "../src/rtsp";

const out = {
  appendLine: (s: string) => {
    if (process.env.FW_SIM_E2E_LOG) console.log("  | " + s);
  },
  show() {},
};
const failures: string[] = [];
const check = (ok: boolean, what: string) => {
  console.log((ok ? "ok:   " : "FAIL: ") + what);
  if (!ok) failures.push(what);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(f: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end && !f()) await sleep(200);
  return f();
}

async function main() {
  const repo = path.resolve(__dirname, "..", "..", ".."); // dist/test -> the repo
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-e2e-"));
  fs.chmodSync(scratch, 0o755);
  let folders: string[] = []; // the window's folders
  const ctl = new WorldController(path.join(repo, "extension", "dist", "world"), out as never, () => folders);
  const memento = new Memento();
  const robots = new Robots(ctl, memento as never);
  const name = ctl.state.config.containerName;
  if (name === "fw_sim_world") throw new Error("refusing to run against the user's container (fw_sim_world)");
  const root = path.join(scratch, "robots"),
    outside = path.join(scratch, "elsewhere"),
    other = path.join(scratch, "other");
  const worldDir = path.join(scratch, "yard"),
    worldFile = path.join(worldDir, WORLD_FILE);
  const rover = path.join(root, "rover");
  fs.mkdirSync(outside);
  fs.mkdirSync(other, { mode: 0o755 });
  fs.mkdirSync(worldDir, { mode: 0o755 });
  const variant = (dir: string, robotName: string) => {
    // a copy of the rover whose robot.yaml says robotName
    fs.cpSync(path.join(repo, "examples", "rover"), dir, { recursive: true });
    const y = path.join(dir, "robot.yaml");
    fs.writeFileSync(y, fs.readFileSync(y, "utf8").replace(/^name: *rover$/m, `name: ${robotName}`));
  };
  variant(path.join(outside, "rover_o"), "rover_o");
  variant(path.join(outside, "rover"), "rover"); // a second checkout of rover
  const inst = (ns = "r1") => ctl.state.instances.find((i) => i.ns === ns);
  const refusal = async (f: () => Promise<unknown>) => {
    try {
      await f();
      return { msg: "" } as { msg: string; e?: Error };
    } catch (e) {
      return { msg: (e as Error).message, e: e as Error };
    }
  };
  const rootProblem = (r: { e?: Error }, restart = false) => r.e instanceof RootProblem && r.e.restart === restart;
  const status = async () =>
    (await ctl.request("status")) as unknown as {
      epoch: number;
      resetting: boolean;
      paused: boolean;
      objects: Record<string, unknown>;
    };
  try {
    await ctl.refresh();
    const noFolder = await refusal(() => ctl.start());
    check(
      noFolder.e instanceof WorldProblem && /no folder is open/.test(noFolder.msg),
      `no folder: Start is refused: ${noFolder.msg}`,
    );
    folders = [worldDir];
    const noWorld = await refusal(() => ctl.start());
    check(
      noWorld.e instanceof WorldProblem && /no world.yaml in/.test(noWorld.msg),
      `a folder without world.yaml: refused: ${noWorld.msg}`,
    );
    fs.writeFileSync(worldFile, defaultWorldText("yard"));
    fs.chmodSync(worldFile, 0o644);
    check(ctl.locate() === worldFile, "a default world.yaml is this window's world");

    settings.robotsRoot = "";
    const unset = await refusal(() => ctl.start());
    check(
      rootProblem(unset) && /no robots root is set/.test(unset.msg) && !ctl.running,
      `no robots root set: Start is refused: ${unset.msg}`,
    );
    const unsetAdd = await refusal(() => robots.add(path.join(outside, "rover_o"), "r9"));
    check(rootProblem(unsetAdd) && robots.saved.length === 0, `and import too: ${unsetAdd.msg}`);
    settings.robotsRoot = root;
    const missing = await refusal(() => ctl.start());
    check(
      rootProblem(missing) && /is not there/.test(missing.msg) && !ctl.running,
      `a robots root that is not there: refused: ${missing.msg}`,
    );

    fs.mkdirSync(root, { mode: 0o755 });
    fs.cpSync(path.join(repo, "examples", "rover"), rover, { recursive: true });
    variant(path.join(root, "wrongname"), "rover_b");
    variant(path.join(root, "rover_c"), "rover_c");
    variant(path.join(root, "rover_u"), "rover_u");
    fs.chmodSync(path.join(root, "rover_u"), 0o700);
    const unreadable = await refusal(() => robots.add(path.join(root, "rover_u"), "r9"));
    check(
      unreadable.msg.includes("chmod -R o+rX") && robots.saved.length === 0,
      `an unreadable folder is refused: ${unreadable.msg}`,
    );
    const ns = await robots.add(rover, "r1");
    check(
      ns === "r1" &&
        JSON.stringify(loadWorld(worldFile).robots.r1) ===
          JSON.stringify({ robot: "rover", position: [0, 0, 0], yaw: 0 }),
      `imported root/rover as r1 while the world is stopped: written to world.yaml (${fs.readFileSync(worldFile, "utf8").match(/r1:.*$/m)?.[0]})`,
    );

    // the first start crashes as Isaac did on the GPU now and then (a stand-in container prints its crash line and
    // exits); the controller must start the world once more by itself
    const realStart = ctl.docker.start.bind(ctl.docker);
    let starts = 0;
    ctl.docker.start = async (c, wd, rt, world) => {
      if (starts++ > 0) return realStart(c, wd, rt, world);
      await ctl.docker.run(["rm", "-f", c.containerName]);
      return (
        await ctl.docker.run([
          "run",
          "-d",
          "--name",
          c.containerName,
          "--entrypoint",
          "sh",
          c.image,
          "-c",
          "echo '[Error] [omni.rtx] GPU crash is detected. Trying to write crash dump into: x.nv-gpudmp'; sleep 1; exit 1",
        ])
      ).stdout.trim();
    };
    await ctl.start();
    ctl.docker.start = realStart;
    check(
      starts === 2 && ctl.state.phase === "running",
      `a crash on the GPU while booting: started once more by itself (${starts} starts)`,
    );
    check(
      ctl.state.phase === "running" && ctl.state.status?.name === "yard",
      `the world runs, named from world.yaml (${ctl.state.status?.name}; ${name}, port ${ctl.state.config.controlPort})`,
    );
    await waitFor(() => (inst()?.built.sensors.length ?? 0) > 0, 20_000);
    check(
      inst()?.path === "/robots/rover/robot.yaml" &&
        JSON.stringify(inst()?.built.sensors.sort()) ===
          JSON.stringify(["front", "gps", "imu", "joints", "lidar", "odom"]),
      `world.yaml's r1 placed when the world started, from /robots/rover, built: ${inst()?.built.sensors}`,
    );
    const m = await ctl.docker.mounts(name);
    check(
      m.get(root) === "/robots" && m.get(worldDir) === "/scene",
      `the robots root at /robots, the world's folder at /scene (${JSON.stringify([...m])})`,
    );
    const ro = await ctl.docker.run(["exec", name, "sh", "-c", "touch /robots/x || touch /scene/x || echo neither"]);
    check(ro.stdout.includes("neither"), "both read-only");
    check((await ctl.docker.worldOf(name)) === worldDir, "the container is labelled with the world's folder");
    const own = await ctl.docker.run([
      "exec",
      name,
      "sh",
      "-c",
      "echo $(id -u) $(stat -c %u /tmp/fw_sim /tmp/fw_sim/usd)",
    ]);
    const [me, ...owners] = own.stdout.trim().split(/\s+/);
    check(
      owners.length === 2 && owners.every((o) => o === me),
      `/tmp/fw_sim and its usd/ are the world's user's ${me}, made at boot (${owners})`,
    );

    const warnings: string[] = [];
    const robotsWithWarn = new Robots(ctl, memento as never, (msg) => {
      warnings.push(msg);
    });
    await robotsWithWarn.add(path.join(root, "rover_c"), "r2");
    check(
      warnings.some((w) => /automatically paused/.test(w)) &&
        !!ctl.state.status?.paused &&
        inst("r2")?.path === "/robots/rover_c/robot.yaml" &&
        JSON.stringify(loadWorld(worldFile).robots.r2?.position) === "[0,1,0]",
      `auto-paused with warning: root/rover_c as r2, placed and written at (0, 1, 0) (${inst("r2")?.path})`,
    );
    await ctl.request("resume");
    check(
      await waitFor(() => (inst("r2")?.built.sensors.length ?? 0) > 0, 10_000),
      `r2 built at the first step after the resume: ${inst("r2")?.built.sensors}`,
    );

    const yaml = path.join(rover, "robot.yaml");
    fs.writeFileSync(yaml, fs.readFileSync(yaml, "utf8").replace(/^ *front:.*\n/m, ""));
    warnings.length = 0;
    await robotsWithWarn.reload("r1");
    check(
      warnings.some((w) => /automatically paused/.test(w)) && !!ctl.state.status?.paused,
      "Reload while running auto-pauses with warning",
    );
    await ctl.request("resume");
    const edited = await waitFor(
      () => !!inst() && !inst()!.declared.sensors.includes("front") && inst()!.built.sensors.length === 5,
      60_000,
    );
    check(edited, `an edit of robot.yaml in the folder is placed by Reload (sensors now ${inst()?.built.sensors})`);

    await ctl.request("pause");
    const wrong = await refusal(() => robots.add(path.join(root, "wrongname"), "r3"));
    check(
      /rename the folder to rover_b/.test(wrong.msg),
      `a folder in the root not named as its robot is refused: ${wrong.msg}`,
    );
    const out_ = await refusal(() => robots.add(path.join(outside, "rover_o"), "r3"));
    check(
      rootProblem(out_) && /is not in the robots root/.test(out_.msg) && !inst("r3"),
      `a folder outside the root is refused, not copied: ${out_.msg}`,
    );
    const second = await refusal(() => robots.add(path.join(outside, "rover"), "r4"));
    check(
      second.msg.includes(rover) && robots.saved.length === 2,
      `a second checkout of rover is refused: ${second.msg}`,
    );

    settings.robotsRoot = other;
    const moved = await refusal(() => robots.add(path.join(root, "wrongname"), "r5"));
    check(
      rootProblem(moved, true) && /restart the world/.test(moved.msg),
      `the root changed while the world runs: refused until a restart: ${moved.msg}`,
    );
    settings.robotsRoot = root;

    setEntry(worldFile, "objects", "wall", { box: [0.2, 4, 2], position: [3, 0, 1] });
    const placed = await robots.apply();
    check(
      JSON.stringify((await status()).objects.wall) === JSON.stringify({ box: [0.2, 4, 2], position: [3, 0, 1] }),
      `a box written into world.yaml while paused is placed: ${placed}`,
    );
    setEntry(worldFile, "objects", "wall", undefined);
    await robots.apply();
    check(!(await status()).objects.wall, "and taken out again");
    await ctl.request("resume");

    await ctl.stop();
    setEntry(worldFile, "robots", "r6", { robot: "rover_x", position: [0, 5, 0], yaw: 0 });
    const gone = await refusal(() => ctl.start());
    check(
      /r6 is a rover_x, but the robots root .* has no rover_x\/robot.yaml/.test(gone.msg) && !ctl.running,
      `a world.yaml robot the root does not have stops a Start: ${gone.msg}`,
    );
    setEntry(worldFile, "robots", "r6", undefined);
    await ctl.start();
    const back = await waitFor(() => !!inst() && !!inst("r2") && inst()!.built.sensors.length > 0, 120_000);
    check(
      back && ctl.state.instances.length === 2 && JSON.stringify(inst("r2")?.position) === "[0,1,0]",
      `after a restart world.yaml's robots are placed again where it says (${ctl.state.instances.map((i) => `${i.ns} at ${i.position}`)})`,
    );

    // the views: the default world's overview, r2's camera, and one written into world.yaml while the world runs
    // (no simulation: the world takes it at once), each received over RTSP as a viewer panel does (src/rtsp.ts)
    type Opened = { url: string; width: number; height: number };
    const play = async (url: string, ms: number) => {
      const c = new RtspClient(url);
      const got: AccessUnit[] = [];
      let codec = "";
      c.on("codec", (x: string) => {
        codec = x;
      });
      c.on("au", (a: AccessUnit) => got.push(a));
      await c.start();
      await sleep(ms);
      c.close();
      return { aus: got.length, firstKey: !!got[0]?.key, codec };
    };
    const vs = (await ctl.request("status")) as unknown as { views: Record<string, unknown> };
    check(!!vs.views?.overview, `the world has world.yaml's views: ${Object.keys(vs.views ?? {})}`);
    const ov = (await ctl.request("open_view", { name: "overview", width: 640, height: 360 })) as unknown as Opened;
    const ovGot = await play(ov.url, 3000);
    check(
      ovGot.aus >= 10 && ovGot.firstKey && /^avc1\./.test(ovGot.codec),
      `overview: ${ovGot.aus} access units in 3 s from a key frame (${ovGot.codec}, ${ov.url})`,
    );
    const cam = (await ctl.request("open_view", { name: "r2/front" })) as unknown as Opened;
    const camGot = await play(cam.url, 2000);
    check(
      cam.width === 384 && camGot.aus >= 8 && camGot.firstKey,
      `r2's camera: ${cam.width}x${cam.height}, ${camGot.aus} access units in 2 s`,
    );
    setEntry(worldFile, "views", "chase", {
      follow: "r2",
      mode: "yaw",
      offset: [-2, 0, 1],
      look_at: [0, 0, 0],
      smooth: 0.3,
      fov: 70,
    });
    await ctl.request("set_views", { views: loadWorld(worldFile).views });
    const chase = (await ctl.request("open_view", { name: "chase", width: 640, height: 360 })) as unknown as Opened;
    const chaseGot = await play(chase.url, 2000);
    check(
      chaseGot.aus >= 5 && chaseGot.firstKey,
      `a view written into world.yaml while the world runs shows at once: ${chaseGot.aus} access units`,
    );
    for (const n of ["overview", "r2/front", "chase"]) await ctl.request("close_view", { name: n });
    const closed = (await ctl.request("status")) as unknown as { open_views: Record<string, unknown> };
    check(Object.keys(closed.open_views ?? {}).length === 0, "closed views are closed in the world (rendered no more)");

    const epoch = ctl.state.status?.epoch ?? 0;
    await ctl.request("reset");
    const started = await waitFor(() => (ctl.state.status?.epoch ?? 0) === epoch + 1, 15_000);
    const st = await status();
    check(started && st.epoch === epoch + 1 && !st.resetting, `reset: epoch ${epoch} -> ${st.epoch}, started again`);

    await ctl.request("pause");
    await robots.remove("r1");
    await robots.remove("r2");
    check(
      ctl.state.instances.length === 0 && robots.saved.length === 0,
      "removed both from the world and from world.yaml",
    );

    const elsewhere = path.join(scratch, "field");
    fs.mkdirSync(elsewhere);
    fs.writeFileSync(path.join(elsewhere, WORLD_FILE), defaultWorldText("field"));
    const otherCtl = new WorldController(path.join(repo, "extension", "dist", "world"), out as never, () => [
      elsewhere,
    ]);
    await otherCtl.refresh();
    check(
      otherCtl.state.phase === "elsewhere" && !otherCtl.running && (otherCtl.state.detail ?? "").includes(worldDir),
      `another folder's window does not attach to this world: ${otherCtl.state.phase}: ${otherCtl.state.detail}`,
    );
    otherCtl.dispose();

    await memento.update("fwSim.robots", [
      { folder: rover, ns: "r7" },
      { folder: path.join(outside, "rover_o"), ns: "r8" },
    ]);
    const legacy = await robots.adoptLegacy();
    check(
      !!loadWorld(worldFile).robots.r7 &&
        !loadWorld(worldFile).robots.r8 &&
        memento.get("fwSim.robots") === undefined &&
        /r8 .*not added/.test(legacy.join(" ")),
      `the robots remembered before world.yaml are moved into it (outside the root: reported): ${legacy}`,
    );
  } finally {
    await ctl.stop().catch(() => undefined);
    await ctl.docker.run(["rm", "-f", name]);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log(failures.length ? `\n${failures.length} problem(s)` : "\nOK");
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
