// The extension's own world lifecycle, end to end, without the VS Code UI: WorldController (docker,
// control channel) and Robots (the remembered list) against a real Isaac world of its own.
//   npm run e2e         (container fw_sim_e2e, control port 47813, ROS_DOMAIN_ID 79: never the user's world)
// Steps: start, import examples/rover as r1, stop, start again (the saved list places r1 again, same
// name, sensors built), reset, remove, stop. What it cannot do: the dialogs, the views, the status bar.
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
  try {
    await ctl.refresh();
    await ctl.start();
    check(ctl.state.phase === "running", `the world runs (${name}, port ${ctl.state.config.controlPort})`);
    const ns = await robots.add(path.join(root, "examples", "rover"), "r1");
    const inst = () => ctl.state.instances.find((i) => i.ns === "r1");
    check(ns === "r1" && !!inst(), "imported examples/rover as r1");
    check(JSON.stringify(inst()?.built.sensors.sort()) === JSON.stringify(["front", "imu", "joints", "lidar", "odom"]),
      `built sensors: ${inst()?.built.sensors}`);
    check(JSON.stringify(robots.saved) === JSON.stringify([{ folder: path.join(root, "examples", "rover"), ns: "r1" }]),
      `remembered: ${JSON.stringify(robots.saved)}`);

    await ctl.stop();
    check(ctl.state.phase === "stopped", "stopped");
    await ctl.start();
    const back = await waitFor(() => !!inst() && inst()!.built.sensors.length > 0, 120_000);
    check(back, `after a restart the saved list places r1 again with the same name (instances: ${ctl.state.instances.map((i) => i.ns)})`);
    check(ctl.state.instances.length === 1, "and nothing else (no renumbering, no r2)");
    check(inst()?.robot === "rover", `instances[].robot is robot.yaml's name: ${inst()?.robot}`);

    const epoch = ctl.state.status?.epoch ?? 0;
    await ctl.request("reset");
    const started = await waitFor(() => (ctl.state.status?.epoch ?? 0) === epoch + 1, 15_000);
    const st = await ctl.request("status") as unknown as { epoch: number; resetting: boolean };
    check(started && st.epoch === epoch + 1 && !st.resetting, `reset: epoch ${epoch} -> ${st.epoch}, started again`);

    await robots.remove("r1");
    check(!inst() && robots.saved.length === 0, "removed r1 from the world and from the list");
  } finally {
    await ctl.stop().catch(() => undefined);
    await ctl.docker.run(["rm", "-f", name]);
  }
  console.log(failures.length ? `\n${failures.length} problem(s)` : "\nOK");
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
