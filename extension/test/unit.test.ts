// Unit tests for the parts that do not need VS Code: docker arguments and pull progress.
//   npm test

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { CACHE_VOLUMES, PullTracker, prepareArgs, rootMount, rosEnv, runArgs } from "../src/docker";
import { configProblems, DEFAULTS, expandHome, WorldConfig } from "../src/settings";

const config: WorldConfig = {
  image: "nvcr.io/nvidia/isaac-sim:6.1.0",
  containerName: "fw_sim_world",
  worldName: "warehouse",
  controlPort: 47811,
  physicsDt: 0.002,
  renderDt: 1 / 60,
  rtf: 1,
  startPaused: false,
  cpuThreads: 4,
  mode: "realtime",
  rosDomainId: null,
  rmw: "rmw_fastrtps_cpp",
  discoveryServer: "",
  env: {},
  extraDockerArgs: [],
  robotsRoot: "",
  geoOrigin: { lat: 47.3977, lon: 8.5456, alt: 488 },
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
  assert.match(s, /--network host --ipc host/);
  assert.match(s, /--gpus all/);
  assert.match(s, /-v \/ext\/dist\/world:\/fw_sim\/world:ro/);
  const img = a.indexOf(config.image);
  assert.equal(a[img - 1], "/isaac-sim/python.sh");
  assert.deepEqual(a.slice(img + 1, img + 3), ["-m", "fw_world.main"]);
  assert.equal(a[a.indexOf("--name", img) + 1], "warehouse");
  assert.equal(a[a.indexOf("--cpu-threads", img) + 1], "4");
  assert.ok(!a.includes("--sensor-qos")); // every data topic is reliable (sim-protocol.md): no setting
  assert.equal(envOf(a).OMNICLIENT_HUB_MODE, "disabled"); // no Omniverse Hub: no assets come from it
  assert.equal(a[a.indexOf("--mode", img) + 1], "realtime");
  assert.equal(a[a.indexOf("--geo-origin", img) + 1], "47.3977,8.5456,488");
  assert.ok(!a.includes("--paused"));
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
  const a = runArgs({ ...config, env: { RMW_IMPLEMENTATION: "rmw_cyclonedds_cpp", X: "a=b" }, extraDockerArgs: ["--shm-size", "2g"], startPaused: true }, "/w", {});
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
  assert.deepEqual(runArgs(config, "/w", {}).filter((x) => x === "--mount"), []); // no root: nothing mounted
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
  const bad = configProblems({ ...DEFAULTS, renderDt: 0.001, cpuThreads: 0, rosDomainId: 300, geoOrigin: { lat: 91, lon: 0, alt: 0 } });
  for (const k of ["renderDt", "cpuThreads", "rosDomainId", "geoOrigin"]) assert.ok(bad.some((p) => p.includes(`fwSim.${k}`)), k);
  assert.ok(configProblems({ ...DEFAULTS, physicsDt: 0 }).some((p) => p.includes("fwSim.physicsDt")));
});
