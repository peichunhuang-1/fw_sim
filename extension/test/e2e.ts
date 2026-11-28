// The extension's own world lifecycle, end to end, without the VS Code UI: WorldController (docker,
// control channel) and Robots (the remembered list) against a real Isaac world of its own.
//   npm run e2e         (container fw_sim_e2e, control port 47813, ROS_DOMAIN_ID 79: never the user's world)
// Steps, on a scratch robots root (fwSim.robotsRoot; never the user's own) and scratch folders
// outside it: with no root set, Start and import are refused (a RootProblem: "Set robots root…");
// with a root that is not there, Start is refused; the root made, an unreadable robot in it is
// refused; start (the root mounted read-only at /robots, /tmp/fw_sim the world's own); import
// root/rover as r1 while the world runs (placed from /robots/rover); edit its robot.yaml and
// Reload: the edit is placed; a folder in the root not named as its robot, a folder outside the
// root, a second checkout of rover are refused; root/rover_c as r2; the root changed while the
// world runs: refused until a restart; stop, start (the saved list places both again; a remembered
// robot outside the root is reported, not copied); reset; remove both. Not here: the dialogs, the views.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Memento, settings } from "./vscode_stub";
import { Robots } from "../src/robots";
import { WorldController } from "../src/world_controller";
import { RootProblem } from "../src/docker";

const out = { appendLine: (s: string) => { if (process.env.FW_SIM_E2E_LOG) console.log("  | " + s); }, show() {} };
const failures: string[] = [];
const check = (ok: boolean, what: string) => { console.log((ok ? "ok:   " : "FAIL: ") + what); if (!ok) failures.push(what); };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(f: () => boolean, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end && !f()) await sleep(200);
  return f();
}

async function main() {
  const repo = path.resolve(__dirname, "..", "..", ".."); // dist/test -> the repo
  const ctl = new WorldController(path.join(repo, "extension", "dist", "world"), out as never);
  const memento = new Memento();
  const robots = new Robots(ctl, memento as never);
  const syncFailed: { text: string; root: boolean }[] = [];
  ctl.on("attached", async () => {
    const failed = await robots.sync();
    for (const f of failed) console.log("sync failed: " + f.text);
    syncFailed.push(...failed);
  });
  const name = ctl.state.config.containerName;
  if (name === "fw_sim_world") throw new Error("refusing to run against the user's container (fw_sim_world)");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-e2e-"));
  fs.chmodSync(scratch, 0o755);
  const root = path.join(scratch, "robots"), outside = path.join(scratch, "elsewhere"), other = path.join(scratch, "other");
  const rover = path.join(root, "rover");
  fs.mkdirSync(outside);
  fs.mkdirSync(other, { mode: 0o755 });
  const variant = (dir: string, robotName: string) => { // a copy of the rover whose robot.yaml says robotName
    fs.cpSync(path.join(repo, "examples", "rover"), dir, { recursive: true });
    const y = path.join(dir, "robot.yaml");
    fs.writeFileSync(y, fs.readFileSync(y, "utf8").replace(/^name: *rover$/m, `name: ${robotName}`));
  };
  variant(path.join(outside, "rover_o"), "rover_o");
  variant(path.join(outside, "rover"), "rover"); // a second checkout of rover
  const inst = (ns = "r1") => ctl.state.instances.find((i) => i.ns === ns);
  const refusal = async (f: () => Promise<unknown>) => {
    try { await f(); return { msg: "" } as { msg: string; e?: Error }; } catch (e) { return { msg: (e as Error).message, e: e as Error }; }
  };
  const rootProblem = (r: { e?: Error }, restart = false) => r.e instanceof RootProblem && r.e.restart === restart;
  try {
    await ctl.refresh();
    settings.robotsRoot = "";
    const unset = await refusal(() => ctl.start());
    check(rootProblem(unset) && /no robots root is set/.test(unset.msg) && !ctl.running, `no robots root set: Start is refused: ${unset.msg}`);
    const unsetAdd = await refusal(() => robots.add(path.join(outside, "rover_o"), "r9"));
    check(rootProblem(unsetAdd) && robots.saved.length === 0, `and import too: ${unsetAdd.msg}`);
    settings.robotsRoot = root;
    const missing = await refusal(() => ctl.start());
    check(rootProblem(missing) && /is not there/.test(missing.msg) && !ctl.running, `a robots root that is not there: refused: ${missing.msg}`);

    fs.mkdirSync(root, { mode: 0o755 });
    fs.cpSync(path.join(repo, "examples", "rover"), rover, { recursive: true });
    variant(path.join(root, "wrongname"), "rover_b");
    variant(path.join(root, "rover_c"), "rover_c");
    variant(path.join(root, "rover_u"), "rover_u");
    fs.chmodSync(path.join(root, "rover_u"), 0o700);
    const unreadable = await refusal(() => robots.add(path.join(root, "rover_u"), "r9"));
    check(unreadable.msg.includes("chmod -R o+rX") && robots.saved.length === 0, `an unreadable folder is refused: ${unreadable.msg}`);

    // the first start crashes as Isaac did on the GPU now and then (a stand-in container prints its crash line and
    // exits); the controller must start the world once more by itself
    const realStart = ctl.docker.start.bind(ctl.docker);
    let starts = 0;
    ctl.docker.start = async (c, worldDir, root) => {
      if (starts++ > 0) return realStart(c, worldDir, root);
      await ctl.docker.run(["rm", "-f", c.containerName]);
      return (await ctl.docker.run(["run", "-d", "--name", c.containerName, "--entrypoint", "sh", c.image, "-c",
        "echo '[Error] [omni.rtx] GPU crash is detected. Trying to write crash dump into: x.nv-gpudmp'; sleep 1; exit 1"])).stdout.trim();
    };
    await ctl.start();
    ctl.docker.start = realStart;
    check(starts === 2 && ctl.state.phase === "running", `a crash on the GPU while booting: started once more by itself (${starts} starts)`);
    check(ctl.state.phase === "running", `the world runs (${name}, port ${ctl.state.config.controlPort})`);
    const m = await ctl.docker.mounts(name);
    check(m.get(root) === "/robots", `the robots root is mounted at /robots (${JSON.stringify([...m])})`);
    const ro = await ctl.docker.run(["exec", name, "touch", "/robots/x"]);
    check(ro.code !== 0, "read-only");
    const own = await ctl.docker.run(["exec", name, "sh", "-c", "echo $(id -u) $(stat -c %u /tmp/fw_sim /tmp/fw_sim/usd)"]);
    const [me, ...owners] = own.stdout.trim().split(/\s+/);
    check(owners.length === 2 && owners.every((o) => o === me), `/tmp/fw_sim and its usd/ are the world's user's ${me}, made at boot (${owners})`);

    const ns = await robots.add(rover, "r1");
    check(ns === "r1" && inst()?.path === "/robots/rover/robot.yaml", `imported root/rover as r1 while the world runs, from /robots/rover (${inst()?.path})`);
    // built a physics step after it is placed (PhysX takes a robot in when it next simulates): the world's event says so
    await waitFor(() => (inst()?.built.sensors.length ?? 0) > 0, 10_000);
    check(JSON.stringify(inst()?.built.sensors.sort()) === JSON.stringify(["front", "gps", "imu", "joints", "lidar", "odom"]),
      `built sensors: ${inst()?.built.sensors}`);

    const yaml = path.join(rover, "robot.yaml");
    fs.writeFileSync(yaml, fs.readFileSync(yaml, "utf8").replace(/^ *front:.*\n/m, ""));
    await robots.reload("r1");
    const edited = await waitFor(() => !!inst() && !inst()!.declared.sensors.includes("front") && inst()!.built.sensors.length === 5, 60_000);
    check(edited, `an edit of robot.yaml in the folder is placed by Reload (sensors now ${inst()?.built.sensors})`);

    const wrong = await refusal(() => robots.add(path.join(root, "wrongname"), "r3"));
    check(/rename the folder to rover_b/.test(wrong.msg), `a folder in the root not named as its robot is refused: ${wrong.msg}`);
    const out_ = await refusal(() => robots.add(path.join(outside, "rover_o"), "r3"));
    check(rootProblem(out_) && /is not in the robots root/.test(out_.msg) && !inst("r3"), `a folder outside the root is refused, not copied: ${out_.msg}`);
    const second = await refusal(() => robots.add(path.join(outside, "rover"), "r4"));
    check(second.msg.includes(rover) && robots.saved.length === 1, `a second checkout of rover is refused: ${second.msg}`);

    await robots.add(path.join(root, "rover_c"), "r2");
    check(inst("r2")?.path === "/robots/rover_c/robot.yaml", `root/rover_c as r2 (${inst("r2")?.path})`);

    settings.robotsRoot = other;
    const moved = await refusal(() => robots.add(path.join(root, "wrongname"), "r5"));
    check(rootProblem(moved, true) && /restart the world/.test(moved.msg), `the root changed while the world runs: refused until a restart: ${moved.msg}`);
    settings.robotsRoot = root;

    await memento.update("fwSim.robots", [...robots.saved, { folder: path.join(outside, "rover_o"), ns: "r6" }]); // remembered from before
    await ctl.stop();
    await ctl.start();
    const back = await waitFor(() => !!inst() && !!inst("r2") && inst()!.built.sensors.length > 0 && syncFailed.length > 0, 120_000);
    check(back && ctl.state.instances.length === 2, `after a restart both are placed again (${ctl.state.instances.map((i) => i.ns)})`);
    check(syncFailed.length === 1 && syncFailed[0].root && /r6 .*is not in the robots root/.test(syncFailed[0].text) && !inst("r6"),
      `a remembered robot outside the root is reported, not copied: ${syncFailed[0]?.text}`);
    await robots.remove("r6");

    const epoch = ctl.state.status?.epoch ?? 0;
    await ctl.request("reset");
    const started = await waitFor(() => (ctl.state.status?.epoch ?? 0) === epoch + 1, 15_000);
    const st = await ctl.request("status") as unknown as { epoch: number; resetting: boolean };
    check(started && st.epoch === epoch + 1 && !st.resetting, `reset: epoch ${epoch} -> ${st.epoch}, started again`);

    await robots.remove("r1");
    await robots.remove("r2");
    check(ctl.state.instances.length === 0 && robots.saved.length === 0, "removed both from the world and from the list");
  } finally {
    await ctl.stop().catch(() => undefined);
    await ctl.docker.run(["rm", "-f", name]);
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  console.log(failures.length ? `\n${failures.length} problem(s)` : "\nOK");
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
