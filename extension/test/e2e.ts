// The extension's own world lifecycle, end to end, without the VS Code UI: WorldController (docker,
// control channel) and Robots (the remembered list) against a real Isaac world of its own.
//   npm run e2e         (container fw_sim_e2e, control port 47813, ROS_DOMAIN_ID 79: never the user's world)
// Steps, on a scratch copy of examples/rover (so robot.yaml can be edited):
//   start, import it as r1 while the world runs (copied in), stop, start again (the saved list
//   places r1 again, same name, now from its read-only mount at /robots/rover), edit robot.yaml in
//   the folder and Reload (the edit is placed, nothing copied), a second checkout of rover is
//   refused, reset, remove r1, start again (no mount). What it cannot do: the dialogs, the views.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Memento } from "./vscode_stub";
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
  const root = path.resolve(__dirname, "..", "..", ".."); // dist/test -> the repo
  const ctl = new WorldController(path.join(root, "extension", "dist", "world"), out as never);
  const memento = new Memento();
  const robots = new Robots(ctl, memento as never);
  ctl.on("attached", async () => {
    const failed = await robots.sync();
    for (const f of failed) console.log("sync failed: " + f);
  });
  const name = ctl.state.config.containerName;
  if (name === "fw_sim_world") throw new Error("refusing to run against the user's container (fw_sim_world)");
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "fw-sim-e2e-rover-"));
  fs.cpSync(path.join(root, "examples", "rover"), folder, { recursive: true });
  let refusedUnreadable = "";
  try { await robots.add(folder, "r1"); } catch (e) { refusedUnreadable = (e as Error).message; } // mkdtemp: 0700
  check(refusedUnreadable.includes("chmod -R o+rX") && robots.saved.length === 0, `an unreadable folder is refused: ${refusedUnreadable}`);
  fs.chmodSync(folder, 0o755);
  const mounts = () => ctl.docker.mounts(name);
  try {
    await ctl.refresh();
    await ctl.start();
    check(ctl.state.phase === "running", `the world runs (${name}, port ${ctl.state.config.controlPort})`);
    const ns = await robots.add(folder, "r1");
    const inst = () => ctl.state.instances.find((i) => i.ns === "r1");
    check(ns === "r1" && !!inst(), "imported the rover as r1 while the world runs");
    check(robots.via.get("r1") === "copy" && inst()?.path === "/robots/rover/robot.yaml",
      `a live import is copied in, to /robots/rover (${robots.via.get("r1")}, ${inst()?.path})`);
    check(JSON.stringify(inst()?.built.sensors.sort()) === JSON.stringify(["front", "imu", "joints", "lidar", "odom"]),
      `built sensors: ${inst()?.built.sensors}`);
    check(JSON.stringify(robots.saved) === JSON.stringify([{ folder, ns: "r1" }]), `remembered: ${JSON.stringify(robots.saved)}`);

    await ctl.stop();
    check(ctl.state.phase === "stopped", "stopped");
    await ctl.start();
    const back = await waitFor(() => !!inst() && inst()!.built.sensors.length > 0, 120_000);
    check(back, `after a restart the saved list places r1 again with the same name (instances: ${ctl.state.instances.map((i) => i.ns)})`);
    check(ctl.state.instances.length === 1, "and nothing else (no renumbering, no r2)");
    check(inst()?.robot === "rover", `instances[].robot is robot.yaml's name: ${inst()?.robot}`);
    const m = await mounts();
    check(m.get(folder) === "/robots/rover" && robots.via.get("r1") === "mount",
      `the restart mounts the folder at /robots/rover and r1 is placed from it (${JSON.stringify([...m])}, ${robots.via.get("r1")})`);
    const ro = await ctl.docker.run(["exec", name, "touch", "/robots/rover/x"]);
    check(ro.code !== 0, "the mount is read-only");

    const yaml = path.join(folder, "robot.yaml");
    fs.writeFileSync(yaml, fs.readFileSync(yaml, "utf8").replace(/^ *front:.*\n/m, ""));
    await robots.reload("r1");
    const edited = await waitFor(() => !!inst() && !inst()!.declared.sensors.includes("front"), 60_000);
    check(edited && robots.via.get("r1") === "mount" && !inst()!.built.sensors.includes("front"),
      `an edit of robot.yaml in the folder is placed by Reload, from the mount (sensors now ${inst()?.built.sensors})`);

    let refused = "";
    try { await robots.add(path.join(root, "examples", "rover"), "r2"); } catch (e) { refused = (e as Error).message; }
    check(refused.includes(folder) && robots.saved.length === 1, `a second checkout of rover is refused: ${refused}`);

    const epoch = ctl.state.status?.epoch ?? 0;
    await ctl.request("reset");
    const started = await waitFor(() => (ctl.state.status?.epoch ?? 0) === epoch + 1, 15_000);
    const st = await ctl.request("status") as unknown as { epoch: number; resetting: boolean };
    check(started && st.epoch === epoch + 1 && !st.resetting, `reset: epoch ${epoch} -> ${st.epoch}, started again`);

    await robots.remove("r1");
    check(!inst() && robots.saved.length === 0, "removed r1 from the world and from the list");
    await ctl.stop();
    await ctl.start();
    const left = [...(await mounts()).values()].filter((d) => d.startsWith("/robots"));
    check(ctl.state.instances.length === 0 && left.length === 0, `after a restart its mount is gone (${left})`);
  } finally {
    await ctl.stop().catch(() => undefined);
    await ctl.docker.run(["rm", "-f", name]);
    fs.rmSync(folder, { recursive: true, force: true });
  }
  console.log(failures.length ? `\n${failures.length} problem(s)` : "\nOK");
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
