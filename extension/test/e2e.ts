// The extension's own world lifecycle, end to end, without the VS Code UI: WorldController (docker,
// control channel) and Robots (the remembered list) against a real Isaac world of its own.
//   npm run e2e         (container fw_sim_e2e, control port 47813, ROS_DOMAIN_ID 79: never the user's world)
// Steps, on a scratch robots root (fwSim.robotsRoot; never the user's ~/robots) holding a copy of
// examples/rover as rover/, and scratch folders outside it:
//   an unreadable folder is refused; start (the root mounted read-only at /robots); import
//   root/rover as r1 while the world runs: placed from /robots/rover at once, no copy, no restart;
//   edit its robot.yaml and Reload: the edit is placed; a folder under the root not named as its
//   robot is refused; a folder outside the root is copied in (told once); a second checkout of
//   rover is refused; stop, start (the saved list places both again: r1 mounted, r2 copied); reset;
//   remove both. What it cannot do: the dialogs, the views.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Memento, settings } from "./vscode_stub";
import { Robots } from "../src/robots";
import { WorldController } from "../src/world_controller";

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
  ctl.on("attached", async () => {
    const failed = await robots.sync();
    for (const f of failed) console.log("sync failed: " + f);
  });
  const name = ctl.state.config.containerName;
  if (name === "fw_sim_world") throw new Error("refusing to run against the user's container (fw_sim_world)");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-e2e-"));
  fs.chmodSync(scratch, 0o755);
  const root = path.join(scratch, "robots"), outside = path.join(scratch, "elsewhere");
  const rover = path.join(root, "rover");
  fs.cpSync(path.join(repo, "examples", "rover"), rover, { recursive: true });
  fs.mkdirSync(outside);
  const variant = (dir: string, robotName: string) => { // a copy of the rover whose robot.yaml says robotName
    fs.cpSync(path.join(repo, "examples", "rover"), dir, { recursive: true });
    const y = path.join(dir, "robot.yaml");
    fs.writeFileSync(y, fs.readFileSync(y, "utf8").replace(/^name: *rover$/m, `name: ${robotName}`));
  };
  variant(path.join(root, "wrongname"), "rover_b");
  variant(path.join(outside, "rover_c"), "rover_c");
  variant(path.join(outside, "rover"), "rover"); // a second checkout of rover
  fs.chmodSync(path.join(outside, "rover"), 0o700);
  settings.robotsRoot = root;
  const told: string[] = [];
  robots.notify = (t) => told.push(t);
  const inst = (ns = "r1") => ctl.state.instances.find((i) => i.ns === ns);
  const refusal = async (folder: string, ns: string) => {
    try { await robots.add(folder, ns); return ""; } catch (e) { return (e as Error).message; }
  };
  try {
    await ctl.refresh();
    const unreadable = await refusal(path.join(outside, "rover"), "r9");
    check(unreadable.includes("chmod -R o+rX") && robots.saved.length === 0, `an unreadable folder is refused: ${unreadable}`);
    fs.chmodSync(path.join(outside, "rover"), 0o755);

    await ctl.start();
    check(ctl.state.phase === "running", `the world runs (${name}, port ${ctl.state.config.controlPort})`);
    const m = await ctl.docker.mounts(name);
    check(m.get(root) === "/robots", `the robots root is mounted at /robots (${JSON.stringify([...m])})`);
    const ro = await ctl.docker.run(["exec", name, "touch", "/robots/x"]);
    check(ro.code !== 0, "read-only");

    const ns = await robots.add(rover, "r1");
    check(ns === "r1" && !!inst(), "imported root/rover as r1 while the world runs");
    check(robots.via.get("r1") === "mount" && inst()?.path === "/robots/rover/robot.yaml" && told.length === 0,
      `placed from the mount at once, nothing copied, no restart (${robots.via.get("r1")}, ${inst()?.path})`);
    check(JSON.stringify(inst()?.built.sensors.sort()) === JSON.stringify(["front", "gps", "imu", "joints", "lidar", "odom"]),
      `built sensors: ${inst()?.built.sensors}`);

    const yaml = path.join(rover, "robot.yaml");
    fs.writeFileSync(yaml, fs.readFileSync(yaml, "utf8").replace(/^ *front:.*\n/m, ""));
    await robots.reload("r1");
    const edited = await waitFor(() => !!inst() && !inst()!.declared.sensors.includes("front"), 60_000);
    check(edited && robots.via.get("r1") === "mount", `an edit of robot.yaml in the folder is placed by Reload (sensors now ${inst()?.built.sensors})`);

    const wrong = await refusal(path.join(root, "wrongname"), "r3");
    check(/rename the folder to rover_b/.test(wrong), `a folder under the root not named as its robot is refused: ${wrong}`);

    await robots.add(path.join(outside, "rover_c"), "r2");
    check(robots.via.get("r2") === "copy" && inst("r2")?.path === "/tmp/fw_sim/robots/rover_c/robot.yaml",
      `a folder outside the root is copied in (${robots.via.get("r2")}, ${inst("r2")?.path})`);
    check(told.length === 1 && told[0].includes(path.join(root, "rover_c")), `and the user is told how to avoid it: ${told[0]}`);
    await robots.reload("r2");
    check(told.length === 1, "once");

    const second = await refusal(path.join(outside, "rover"), "r4");
    check(second.includes(rover) && robots.saved.length === 2, `a second checkout of rover is refused: ${second}`);

    await ctl.stop();
    await ctl.start();
    const back = await waitFor(() => !!inst() && !!inst("r2") && inst()!.built.sensors.length > 0, 120_000);
    check(back && ctl.state.instances.length === 2, `after a restart both are placed again (${ctl.state.instances.map((i) => i.ns)})`);
    check(robots.via.get("r1") === "mount" && robots.via.get("r2") === "copy", `r1 from the mount, r2 copied (${[...robots.via]})`);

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
