// Unit tests for the parts that do not need VS Code: docker arguments and pull progress.
//   npm test

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { bootCrash, CACHE_VOLUMES, PullTracker, prepareArgs, rootMount, rosEnv, runArgs } from "../src/docker";
import { configProblems, DEFAULTS, expandHome, WorldConfig } from "../src/settings";
import { createLineSplitter, stripAnsi } from "../src/shared/streams";

const config: WorldConfig = {
  ...DEFAULTS,
  renderDt: 1 / 60,
  cpuThreads: 4,
};

function envOf(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  args.forEach((a, i) => {
    if (a === "-e") {
      const [k, ...v] = args[i + 1].split("=");
      out[k] = v.join("=");
    }
  });
  return out;
}

test("runArgs: host network, GPU, world mounted read-only, the server after the image", () => {
  const a = runArgs(config, "/ext/dist/world", {});
  const s = a.join(" ");
  assert.match(s, / --view-port 47820/);
  assert.match(s, /--network host --ipc host/);
  assert.match(s, /--gpus all/);
  assert.match(s, /-v \/ext\/dist\/world:\/fw_sim\/world:ro/);
  const img = a.indexOf(config.image);
  assert.equal(a[img - 1], "/isaac-sim/python.sh");
  assert.deepEqual(a.slice(img + 1, img + 3), ["-m", "fw_world.main"]);
  assert.equal(a[a.indexOf("--cpu-threads", img) + 1], "4");
  assert.ok(!a.includes("--sensor-qos")); // every data topic is reliable (sim-protocol.md): no setting
  assert.equal(envOf(a).OMNICLIENT_HUB_MODE, "disabled"); // no Omniverse Hub: no assets come from it
  assert.ok(!a.includes("--mode")); // it runs in the mode of the fw launch that connects (sim-protocol.md, hello)
  for (const gone of ["--name", "--dt", "--geo-origin"]) assert.ok(!a.slice(img).includes(gone), gone); // the world's: world.yaml
  assert.ok(!a.includes("--paused"));
});

test("runArgs: the world's folder read-only at /scene, its label, and the world as JSON in FW_SIM_WORLD", () => {
  const json = JSON.stringify({ fw_world: 1, name: "yard", robots: {} });
  const a = runArgs(config, "/ext/dist/world", {}, "", { folder: "/home/u/worlds/yard", json });
  const mount = a[a.indexOf("--mount") + 1];
  assert.equal(mount, "type=bind,source=/home/u/worlds/yard,target=/scene,readonly");
  assert.ok(a.includes("fw_sim.world=/home/u/worlds/yard"));
  assert.equal(envOf(a).FW_SIM_WORLD, json); // not an argument: libcarb reads the command line itself
  assert.ok(a.indexOf("--mount") < a.indexOf(config.image));
  assert.ok(!runArgs(config, "/w", {}).includes("--mount")); // no world, no root: nothing mounted
});

test("rosEnv: Humble, the domain from settings, else the host, else 0", () => {
  assert.equal(rosEnv(config, {}).ROS_DOMAIN_ID, "0");
  assert.equal(rosEnv(config, { ROS_DOMAIN_ID: "7" }).ROS_DOMAIN_ID, "7");
  assert.equal(rosEnv({ ...config, rosDomainId: 3 }, { ROS_DOMAIN_ID: "7" }).ROS_DOMAIN_ID, "3");
  assert.equal(rosEnv(config, {}).ROS_DISTRO, "humble");
  assert.equal(rosEnv(config, {}).ROS_DISCOVERY_SERVER, undefined);
  assert.equal(rosEnv({ ...config, discoveryServer: "10.0.0.2:11811" }, {}).ROS_DISCOVERY_SERVER, "10.0.0.2:11811");
});

test("runArgs: user env overrides, extra args go before the image, paused", () => {
  const a = runArgs(
    {
      ...config,
      env: { RMW_IMPLEMENTATION: "rmw_cyclonedds_cpp", X: "a=b" },
      extraDockerArgs: ["--shm-size", "2g"],
      startPaused: true,
    },
    "/w",
    {},
  );
  const env = envOf(a);
  assert.equal(env.RMW_IMPLEMENTATION, "rmw_cyclonedds_cpp");
  assert.equal(env.X, "a=b");
  assert.equal(env.ACCEPT_EULA, "Y");
  assert.ok(a.indexOf("--shm-size") < a.indexOf(config.image));
  assert.equal(a[a.length - 1], "--paused");
});

test("runArgs: the robots root is bind-mounted read-only at /robots, once, before the image", () => {
  const a = runArgs(config, "/w", {}, "/home/u/robots/");
  const mounts = a.filter((_, i) => a[i - 1] === "--mount");
  assert.deepEqual(mounts, ["type=bind,source=/home/u/robots,target=/robots,readonly"]);
  assert.ok(a.indexOf("--mount") < a.indexOf(config.image));
  assert.deepEqual(
    runArgs(config, "/w", {}).filter((x) => x === "--mount"),
    [],
  ); // no root: nothing mounted
  // docker parses --mount as CSV: a comma or a quote in a path is quoted
  assert.ok(rootMount('/home/u/a,b"c')[1].includes('"source=/home/u/a,b""c"'));
});

test("expandHome: ~ is the home folder, empty stays empty (no root)", () => {
  assert.equal(expandHome("~/robots", "/home/u"), "/home/u/robots");
  assert.equal(expandHome("~", "/home/u"), "/home/u");
  assert.equal(expandHome("  ", "/home/u"), "");
  assert.equal(expandHome("/srv/robots/", "/home/u"), "/srv/robots");
});

test("PullTracker counts finished layers", () => {
  const t = new PullTracker();
  t.feed("5.1.0: Pulling from nvidia/isaac-sim");
  t.feed("aaaaaaaaaaaa: Pulling fs layer");
  t.feed("bbbbbbbbbbbb: Already exists");
  let p = t.feed("cccccccccccc: Pulling fs layer");
  assert.deepEqual([p.layers, p.done], [3, 1]);
  p = t.feed("aaaaaaaaaaaa: Pull complete");
  assert.deepEqual([p.layers, p.done], [3, 2]);
});

test("prepareArgs hands every cache volume to the image's user, as root, and nothing else", () => {
  const a = prepareArgs("img");
  assert.deepEqual(a.slice(0, 6), ["run", "--rm", "-u", "0", "--entrypoint", "chown"]);
  const img = a.indexOf("img");
  assert.deepEqual(a.slice(img + 1), ["1234:1234", ...Object.values(CACHE_VOLUMES)]);
  for (const v of Object.keys(CACHE_VOLUMES)) assert.ok(a.some((x) => x.startsWith(`${v}:`)));
});

test("rosEnv: Fast DDS over UDP only (shared memory does not cross users); not for Cyclone", () => {
  assert.equal(rosEnv(config, {}).FASTRTPS_DEFAULT_PROFILES_FILE, "/fw_sim/world/fastdds_udp.xml");
  assert.equal(rosEnv({ ...config, rmw: "rmw_cyclonedds_cpp" }, {}).FASTRTPS_DEFAULT_PROFILES_FILE, undefined);
});

test("the settings' defaults are package.json's", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "package.json"), "utf8")); // from dist/test
  const props: Record<string, { default: unknown }> = pkg.contributes.configuration.properties;
  const declared = Object.fromEntries(Object.entries(props).map(([k, v]) => [k.replace(/^fwSim\./, ""), v.default]));
  assert.deepEqual(declared, DEFAULTS);
});

test("configProblems: the defaults pass; bad values are named", () => {
  assert.deepEqual(configProblems(DEFAULTS), []);
  const bad = configProblems({ ...DEFAULTS, renderDt: -1, cpuThreads: 0, rosDomainId: 300 });
  for (const k of ["renderDt", "cpuThreads", "rosDomainId"])
    assert.ok(
      bad.some((p) => p.includes(`fwSim.${k}`)),
      k,
    );
});

test("bootCrash: Isaac's crash while starting is told apart from other exits", () => {
  // the lines of the 2026-11-28 crash (Vulkan's start, the driver out of host memory)
  const gpu =
    "2026-11-28T06:17:35Z [13,196ms] [Error] [omni.rtx] GPU crash is detected. Trying to write crash dump into: x.nv-gpudmp\n";
  const seg =
    "[Fatal] [carb.crashreporter-breakpad.plugin] [crash] NOTE: *** indicates a low-confidence frame\n" +
    "[Warning] [carb.crashreporter-breakpad.plugin] terminating this process with exit code 139.\n";
  assert.match(bootCrash(gpu) ?? "", /crashed on the GPU/);
  assert.match(bootCrash(seg) ?? "", /crashed while starting/);
  assert.equal(
    bootCrash("OSError: [Errno 98] Address already in use\n[16.727s] Simulation App Shutting Down\n"),
    undefined,
  );
  assert.equal(bootCrash("[fw_sim t=0.000s k=0 epoch=0] world 'fw_sim' up\n"), undefined);
});

test("stripAnsi & createLineSplitter clean ANSI color codes from process output", () => {
  const esc = String.fromCharCode(0x1b);
  const raw = `${esc}[38;5;159m[Genesis] [INFO] Building scene ${esc}[38;5;121m${esc}[3m<31ef029>${esc}[0m${esc}[38;5;159m...${esc}[0m`;
  assert.equal(stripAnsi(raw), "[Genesis] [INFO] Building scene <31ef029>...");

  const lines: string[] = [];
  const s = createLineSplitter((l) => lines.push(l), true);
  s.feed(`${raw}\n${esc}[0m   \nplain line`);
  s.flush();
  assert.deepEqual(lines, ["[Genesis] [INFO] Building scene <31ef029>...", "plain line"]);
});
