// The user's flow in a real VS Code: commands (as the buttons and menus run them), the three views,
// the status bar, against a real Isaac world of its own (run.ts). The dialogs are answered through
// the extension's `ui` fields.
import * as assert from "node:assert";
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";

const EXT = "fw.fw-sim";
const repo = process.env.FW_SIM_REPO!;
// the tests' robots root with a scratch copy of the rover (test_vscode.sh): Reload of an edited
// robot.yaml; the repo's example is never edited
if (!process.env.FW_SIM_WORK)
  throw new Error("FW_SIM_WORK: run these with tests/test_vscode.sh (the tests' robots root)");
const root = path.join(process.env.FW_SIM_WORK, "robots");
const rover = path.join(root, "rover");
const placedFrom = "mounted";
type Api = any;

async function until<T>(what: string, f: () => T, ok: (v: T) => boolean, ms = 180_000): Promise<T> {
  const end = Date.now() + ms;
  let v = f();
  while (!ok(v)) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}; last: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 250));
    v = f();
  }
  return v;
}

const labels = (items: vscode.TreeItem[]) =>
  items.map((i) => `${i.label}${i.description ? ` = ${i.description}` : ""}`);

/** A fw box that says hello (or one the world refuses), from rclpy: the "fw launches" view shows it. Two at once need
 * names of their own: a second hello from one node is, to the world, a launch that was killed and run again. */
function box(mode: string, launch: string, name: string): ChildProcess {
  const py = `
import json, time, rclpy
from rclpy.qos import QoSProfile, ReliabilityPolicy, DurabilityPolicy
from std_msgs.msg import String
rclpy.init(); n = rclpy.create_node("${name}", namespace="/r1")
p = n.create_publisher(String, "/fw_sim/hello", QoSProfile(depth=100, reliability=ReliabilityPolicy.RELIABLE, durability=DurabilityPolicy.TRANSIENT_LOCAL))
p.publish(String(data=json.dumps({"proto": 1, "op": "hello", "launch": "${launch}", "box": "${name}", "boxes": ["ctl", "est"], "node": "/r1/${name}",
  "ns": "r1", "mode": "${mode}", "fw_version": "test", "ros_distro": "humble"})))
end = time.time() + 600
while time.time() < end: rclpy.spin_once(n, timeout_sec=0.1)
`;
  return spawn("python3", ["-c", py], { env: { ...process.env, ROS_DOMAIN_ID: "80" }, stdio: "ignore" });
}

suite("fw sim in VS Code", () => {
  let api: Api;
  const boxes: ChildProcess[] = [];
  const errors: string[] = [];

  suiteSetup(async () => {
    const ext = vscode.extensions.getExtension(EXT)!;
    api = await ext.activate();
    assert.ok(api, "activate() returns the test API in test mode");
    assert.notStrictEqual(api.ctl.state.config.containerName, "fw_sim_world", "never the user's world");
    // a command that fails shows its error, which nobody answers here: recorded (a test then fails on what it sees)
    api.ui.error = async (text: string) => {
      errors.push(text);
      console.log(`      (error shown: ${text})`);
      return undefined;
    };
  });

  suiteTeardown(async () => {
    for (const b of boxes) b.kill();
    await vscode.commands.executeCommand("fwSim.stop");
    await api?.ctl.docker.run(["rm", "-f", api.ctl.state.config.containerName]);
  });

  test("the extension under test is the one it should be (dev build, or the installed .vsix)", () => {
    const where = vscode.extensions.getExtension(EXT)!.extensionPath;
    const installed = process.env.FW_SIM_EXPECT_INSTALLED;
    if (installed) {
      assert.ok(where.startsWith(installed + path.sep), `${where} is not under ${installed}`);
      assert.ok(!where.startsWith(repo), `${where} is the checkout`);
    } else {
      assert.strictEqual(where, path.join(repo, "extension"));
    }
  });

  test("every command the extension contributes is registered", async () => {
    const pkg = vscode.extensions.getExtension(EXT)!.packageJSON;
    const have = new Set(await vscode.commands.getCommands(true));
    const missing = pkg.contributes.commands
      .map((c: { command: string }) => c.command)
      .filter((c: string) => !have.has(c));
    assert.deepStrictEqual(missing, []);
  });

  test("no world: the World section's hover says so; Create a default world here writes this window's world.yaml", async () => {
    const ws = vscode.workspace.workspaceFolders![0].uri.fsPath;
    const file = path.join(ws, "world.yaml");
    assert.ok(!fs.existsSync(file), "the test workspace starts without a world");
    await until(
      "no world found",
      () => api.ctl.state.worldProblem ?? "",
      (p: string) => /no world.yaml/.test(p),
      30_000,
    );
    assert.deepStrictEqual(api.views.world.getChildren(), [], "no items: the view's welcome shows");
    // the sidebar is one tree: seven sections, and a section with nothing shows its hints (here: create a world)
    const sections = api.sidebar.getChildren();
    assert.deepStrictEqual(
      sections.map((i: vscode.TreeItem) => i.label),
      ["World", "Objects", "Asset Libraries", "Robots", "Views", "Shared robots & worlds", "fw launches"],
    );
    // what a section has to say is text in its header's hover, apart from its buttons
    assert.ok(api.sidebar.notes("world").some((n: { text: string }) => /No world/.test(n.text)));
    const tip = api.sidebar.getTreeItem(sections[0]).tooltip as vscode.MarkdownString;
    assert.ok(/No world/.test(tip.value) && !/command:/.test(tip.value), tip.value);
    // it asks blank or a template (room, street, warehouse): blank
    let offered: string[] = [];
    api.ui.pickItem = async (items: vscode.QuickPickItem[]) => {
      offered = items.map((i) => i.label);
      return items.find((i) => i.label === "Blank");
    };
    await vscode.commands.executeCommand("fwSim.createWorld");
    assert.deepStrictEqual(offered, ["Blank", "room", "street", "warehouse"]);
    assert.ok(fs.existsSync(file) && /^fw_world: 1$/m.test(fs.readFileSync(file, "utf8")), "a default world.yaml");
    assert.strictEqual(api.ctl.state.worldFile, file);
    assert.ok(labels(api.views.world.getChildren()).includes(`world.yaml = ${file}`));
  });

  test("stopped: the World view and the status bar say so", async () => {
    await until(
      "the image check",
      () => api.ctl.state.phase,
      (p) => p !== "unknown",
      60_000,
    );
    assert.strictEqual(api.ctl.state.phase, "stopped", "the image is pulled and the test world is not running");
    assert.match(api.bar.text, /sim stopped/);
    const top = labels(api.views.world.getChildren());
    assert.ok(top.includes("World = stopped"), top.join(" | "));
    const env = api.views.world.getChildren().find((i: vscode.TreeItem) => i.label === "Environment");
    const envl = labels(api.views.world.getChildren(env));
    assert.ok(
      envl.includes("Container = fw_sim_vscode (none)") || envl.some((l) => l.startsWith("Container = fw_sim_vscode")),
      envl.join(" | "),
    );
    assert.ok(envl.includes("ROS_DOMAIN_ID = 80") && envl.includes("Control port = 47814"), envl.join(" | "));
  });

  test("the robots root is the assets folder's robots/ (FW_ASSETS_DIR here), with no setting for it", async () => {
    assert.strictEqual(await api.robots.root(), root);
    assert.strictEqual(vscode.workspace.getConfiguration("fwSim").inspect("robotsRoot")?.defaultValue, undefined);
  });

  test("Shared robots & worlds: the robots root's rover is listed (not a repository yet), its commands are there", async () => {
    await api.views.repos.reload();
    const groups = api.views.repos.getChildren();
    assert.deepStrictEqual(labels(groups), ["Robots = 1", "Worlds = none yet"]);
    const rows = api.views.repos.getChildren(groups[0]);
    assert.deepStrictEqual(
      rows.map((r: vscode.TreeItem) => `${String(r.label)}: ${String(r.description)}`),
      ["rover: not a git repository"],
    );
    const section = api.sidebar.section("repos");
    assert.strictEqual(section.spec.label, "Shared robots & worlds");
    const all = await vscode.commands.getCommands(true);
    for (const c of ["clone", "import", "createWorld", "fetchAll", "commit", "push", "pull", "switch", "delete"]) {
      assert.ok(all.includes(`fwSim.repo.${c}`), c);
    }
  });

  test("Start: running, the time moves in the status bar", async () => {
    await vscode.commands.executeCommand("fwSim.start");
    assert.strictEqual(api.ctl.state.phase, "running", `${api.ctl.state.detail} ${errors.join(" | ")}`);
    await until(
      "the status bar to show the speed",
      () => api.bar.text,
      (t: string) => /sim \d+\.\d\d× \d+\.\d{3} s/.test(t),
      30_000,
    );
    const top = labels(api.views.world.getChildren());
    assert.ok(top.includes("World = running"), top.join(" | "));
    assert.ok(
      top.some((l) => l.startsWith("Mode = realtime")),
      top.join(" | "),
    );
  });

  test("Import a robot: auto-pauses with warning while running; dialogs answered, r1 in the Robots view with what was built", async () => {
    const warnings: string[] = [];
    const origWarn = api.ui.warn;
    api.ui.warn = async (text: string) => {
      warnings.push(text);
      return undefined;
    };
    api.ui.pickFolder = async () => rover;
    api.ui.ask = async (o: vscode.InputBoxOptions) => {
      assert.strictEqual(o.value, "r1", "proposes r1");
      return "r1";
    };
    await vscode.commands.executeCommand("fwSim.addRobot");
    api.ui.warn = origWarn;
    assert.ok(
      warnings.some((w) => /automatically paused/.test(w)),
      "warns that the world was automatically paused",
    );
    assert.strictEqual(api.ctl.state.status?.paused, true, "world is paused after import");
    await vscode.commands.executeCommand("fwSim.resume");
    const ws = vscode.workspace.workspaceFolders![0].uri.fsPath;
    assert.match(
      fs.readFileSync(path.join(ws, "world.yaml"), "utf8"),
      /r1: \{ robot: rover, position: \[0, 0, 0\], yaw: 0 \}/,
      "written to world.yaml",
    );
    await until(
      "r1 in the Robots view",
      () => api.views.instances.getChildren(),
      (v: vscode.TreeItem[]) => v.length === 1,
    );
    // built a physics step after it is placed (PhysX takes a robot in when it next simulates); an item's children are
    // made with it, so r1 is taken again once its sensors are built
    await until(
      "r1's sensors built",
      () => api.views.instances.getChildren(api.views.instances.getChildren()[0]),
      (k: vscode.TreeItem[]) => k.some((i) => i.label === "sensors" && i.description === "6/6 built"),
      10_000,
    );
    const [r1] = api.views.instances.getChildren();
    assert.strictEqual(r1.label, "r1");
    assert.strictEqual(r1.description, "rover · in the world");
    assert.strictEqual(r1.contextValue, "fwSim.instance.placed");
    const kids = api.views.instances.getChildren(r1);
    const by = (n: string) => labels(api.views.instances.getChildren(kids.find((k: vscode.TreeItem) => k.label === n)));
    assert.deepStrictEqual(by("sensors").sort(), [
      "front = /r1/front",
      "gps = /r1/gps",
      "imu = /r1/imu",
      "joints = /r1/joints",
      "lidar = /r1/lidar",
      "odom = /r1/odom",
    ]);
    assert.deepStrictEqual(by("actuators").sort(), ["base = /r1/base/cmd", "wheels = /r1/wheels/cmd"]);
    assert.deepStrictEqual(by("truth"), ["base_link = /r1/truth/base_link"]);
    const folder = labels(kids).find((l) => l.startsWith("folder"));
    assert.strictEqual(folder, `folder = ${rover} · ${placedFrom}`, "in the robots root: mounted at once, no restart");
  });

  test("A second rover asks first; declining imports nothing", async () => {
    api.ui.pickFolder = async () => rover;
    api.ui.ask = async () => "r2";
    let asked = "";
    api.ui.confirm = async (text: string) => {
      asked = text;
      return undefined;
    };
    await vscode.commands.executeCommand("fwSim.addRobot");
    assert.match(asked, /already a rover in the world \(r1\)/);
    // fw's graph names the instance in robots: (sim: { instance } is an error since fw 85fe765)
    assert.match(asked, /robots: <name>: \{ kind: rover, instance: r2 \} or fw launch --instance r2/);
    assert.strictEqual(api.views.instances.getChildren().length, 1);
  });

  test("Pause and Resume: the World view and the status bar follow", async () => {
    await vscode.commands.executeCommand("fwSim.pause");
    await until(
      "paused",
      () => api.bar.text,
      (t: string) => /sim paused/.test(t),
      10_000,
    );
    assert.ok(labels(api.views.world.getChildren()).includes("World = paused"));
    await vscode.commands.executeCommand("fwSim.resume");
    await until(
      "running again",
      () => api.bar.text,
      (t: string) => /×/.test(t),
      10_000,
    );
  });

  test("Views: world.yaml's overview and r1's camera listed; a click opens a panel that decodes the stream; closing it closes the view", async () => {
    const openInWorld = async () => Object.keys((await api.ctl.request("status")).open_views ?? {}).sort();
    const closedInWorld = async () => {
      for (let i = 0; i < 40 && (await openInWorld()).length; i++) await new Promise((r) => setTimeout(r, 250));
      return openInWorld();
    };
    const items = await until(
      "the views",
      () => labels(api.views.views.getChildren()),
      (l: string[]) => l.some((x) => x.startsWith("overview")) && l.some((x) => x.startsWith("r1/front")),
      30_000,
    );
    assert.ok(items.includes("overview = fixed at (-4, -4, 3)"), items.join(" | "));
    assert.ok(items.includes("r1/front = camera 64×48 · 10 Hz"), items.join(" | "));
    await vscode.commands.executeCommand("fwSim.openView", "overview");
    const p = api.viewers.panels.get("overview");
    assert.ok(p, "a panel for overview");
    await until(
      "frames decoded in the overview panel",
      () => p.stats.decoded,
      (n: number) => n >= 10,
      60_000,
    );
    assert.deepStrictEqual(await openInWorld(), ["overview"]);
    assert.ok(labels(api.views.views.getChildren()).includes("overview = fixed at (-4, -4, 3) · showing"));
    p.panel.dispose();
    assert.deepStrictEqual(await closedInWorld(), [], "a closed panel closes its view: the world renders it no more");

    await vscode.commands.executeCommand("fwSim.openView", "r1/front");
    const c = api.viewers.panels.get("r1/front");
    await until(
      "r1/front's frames decoded",
      () => c.stats.decoded,
      (n: number) => n >= 5,
      60_000,
    );
    c.panel.dispose();

    // Add a view…: following r1, written into world.yaml (every key, to edit there) and shown at once
    api.ui.pick = async (choices: string[]) => choices.find((x) => x === "Follow r1");
    api.ui.ask = async (o: vscode.InputBoxOptions) => o.value;
    await vscode.commands.executeCommand("fwSim.addView");
    const ws = vscode.workspace.workspaceFolders![0].uri.fsPath;
    assert.match(
      fs.readFileSync(path.join(ws, "world.yaml"), "utf8"),
      /chase_r1: \{ follow: r1, mode: yaw, offset: \[-3, 0, 1\.5\]/,
    );
    const ch = api.viewers.panels.get("chase_r1");
    await until(
      "chase_r1's frames decoded",
      () => ch.stats.decoded,
      (n: number) => n >= 5,
      60_000,
    );
    assert.deepStrictEqual(errors, [], `unexpected error dialogs: ${errors.join(" | ")}`);
    ch.panel.dispose();
    assert.deepStrictEqual(await closedInWorld(), []);

    // Edit (the item's pencil): in the World Editor; its page is up once the tab has the world's name
    const chase = () => api.views.views.getChildren().find((i: { view: string }) => i.view === "chase_r1");
    await vscode.commands.executeCommand("fwSim.editView", chase());
    const tabs = () => vscode.window.tabGroups.all.flatMap((group) => group.tabs);
    const editor = await until(
      "the World Editor",
      () => tabs().find((t) => t.label.startsWith("World Editor: ")),
      (t) => !!t,
      30_000,
    );
    await api.editor.setParent([chase().ref]);
    const edited = fs.readFileSync(path.join(ws, "world.yaml"), "utf8");
    assert.match(edited, /chase_r1: \{ position: \[-3, 0, 1\.5\], look_at: \[0, 0, 0\]/, "r1 stands at the origin");
    assert.ok(labels(api.views.views.getChildren()).includes("chase_r1 = fixed at (-3, 0, 1.5)"), "listed at once");
    await vscode.window.tabGroups.close(editor!);

    // Remove (the item's trash button): out of world.yaml and the list
    await vscode.commands.executeCommand("fwSim.removeView", chase());
    assert.doesNotMatch(fs.readFileSync(path.join(ws, "world.yaml"), "utf8"), /chase_r1:/);
    assert.ok(!labels(api.views.views.getChildren()).some((l) => l.startsWith("chase_r1")));
  });

  test("fw launches: a box that said hello, and one the world refused with its reason", async () => {
    // the world runs in the mode of the launch that connects: good1 first (realtime), so bad1 (lockstep) is refused
    boxes.push(box("realtime", "good1", "ctl"));
    await until(
      "good1",
      () => api.views.launches.getChildren(),
      (v: vscode.TreeItem[]) => v.length >= 1,
      60_000,
    );
    boxes.push(box("lockstep", "bad1", "est"));
    const items = await until(
      "two launches",
      () => api.views.launches.getChildren(),
      (v: vscode.TreeItem[]) => v.length >= 2,
      60_000,
    );
    const l = labels(items);
    assert.ok(l.includes("launch good1 = r1 · 1/2 boxes"), l.join(" | "));
    assert.ok(
      labels(api.views.launches.getChildren(items.find((i: vscode.TreeItem) => i.label === "launch good1"))).includes(
        "est = no hello yet",
      ),
    );
    const bad = items.find((i: vscode.TreeItem) => i.label === "bad1/est");
    assert.ok(bad?.description === "refused", l.join(" | "));
    assert.ok(
      labels(api.views.launches.getChildren(bad)).some((p) =>
        /mode 'lockstep', the world runs realtime for launch good1/.test(p),
      ),
    );
  });

  test("Reset: a new epoch, the time from 0", async () => {
    for (const b of boxes.splice(0)) b.kill(); // a box that never says ready would hold the reset for 10 s
    await until(
      "the boxes gone",
      () => api.ctl.state.participants.launches.length,
      (n: number) => n === 0,
      30_000,
    );
    const epoch = api.ctl.state.status.epoch;
    await vscode.commands.executeCommand("fwSim.reset");
    await until(
      "the new epoch",
      () => api.ctl.state.status.epoch,
      (e: number) => e === epoch + 1,
      30_000,
    );
    const time = labels(api.views.world.getChildren()).find((x) => x.startsWith("Time"))!;
    assert.match(time, new RegExp(`epoch ${epoch + 1}`));
  });

  test("Reload (the item's menu, paused): r1 is placed again", async () => {
    const [r1] = api.views.instances.getChildren();
    await vscode.commands.executeCommand("fwSim.pause");
    await vscode.commands.executeCommand("fwSim.reloadInstance", r1);
    await vscode.commands.executeCommand("fwSim.resume");
    await until(
      "r1 back",
      () => api.views.instances.getChildren(),
      (v: vscode.TreeItem[]) => v.length === 1 && v[0].description === "rover · in the world",
    );
  });

  test("Restart: world.yaml's r1 comes back with the same name", async () => {
    await vscode.commands.executeCommand("fwSim.restart");
    assert.strictEqual(api.ctl.state.phase, "running");
    const v = await until(
      "r1 placed again",
      () => api.views.instances.getChildren(),
      (x: vscode.TreeItem[]) => x.length === 1 && x[0].description === "rover · in the world",
    );
    assert.strictEqual(v[0].label, "r1");
    const folder = labels(api.views.instances.getChildren(v[0])).find((l) => l.startsWith("folder"));
    assert.strictEqual(folder, `folder = ${rover} · ${placedFrom}`);
    const mounts = await api.ctl.docker.mounts(api.ctl.state.config.containerName);
    assert.strictEqual(mounts.get(root), "/robots", "the robots root, read-only at /robots");
  });

  test("Edit robot.yaml in the robot's folder, Reload: the edit is in the world (from the mount)", async function () {
    if (!process.env.FW_SIM_WORK) this.skip(); // needs the scratch copy
    const yaml = path.join(rover, "robot.yaml");
    fs.writeFileSync(yaml, fs.readFileSync(yaml, "utf8").replace(/^ *front:.*\n/m, ""));
    const [r1] = api.views.instances.getChildren();
    await vscode.commands.executeCommand("fwSim.pause");
    await vscode.commands.executeCommand("fwSim.reloadInstance", r1);
    await vscode.commands.executeCommand("fwSim.resume");
    const sensors = () => {
      const [item] = api.views.instances.getChildren();
      const s = item && api.views.instances.getChildren(item).find((k: vscode.TreeItem) => k.label === "sensors");
      return s ? labels(api.views.instances.getChildren(s)).sort() : [];
    };
    await until(
      "r1 without front",
      sensors,
      (l: string[]) => l.length === 5 && !l.some((x) => x.startsWith("front")),
      60_000,
    );
  });

  test("world.yaml edited outside: written over, replaced by a new file, gone for a moment: the paused world has it", async () => {
    const file: string = api.ctl.state.worldFile;
    const text = fs.readFileSync(file, "utf8");
    const withObjects = (names: string[]) => {
      const entries = names.map((n, i) => `\n  ${n}: { box: [0.2, 0.2, 0.2], position: [2, ${i}, 0.1] }`);
      return text.replace(/^objects:.*$/m, `objects:${entries.join("") || " {}"}`);
    };
    const inWorld = async (want: string[]) => {
      const objects = async () => Object.keys((await api.ctl.request("status")).objects).sort();
      for (let i = 0; i < 80 && String(await objects()) !== String(want); i++) {
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.deepStrictEqual(await objects(), want);
    };
    const warned: string[] = [];
    const origWarn = api.ui.warn;
    api.ui.warn = async (t: string) => void warned.push(t);
    fs.writeFileSync(file, withObjects(["a"]));
    await inWorld(["a"]);
    api.ui.warn = origWarn;
    assert.ok(api.ctl.state.status.paused);
    assert.deepStrictEqual(
      warned.map((w) => /automatically paused/.test(w)),
      [true],
      `one warning: ${warned.join(" | ")}`,
    );
    fs.writeFileSync(`${file}.new`, withObjects(["a", "b"]));
    fs.renameSync(`${file}.new`, file); // as vim, git and the extension itself write it
    await inWorld(["a", "b"]);
    fs.rmSync(file);
    await until(
      "no world.yaml",
      () => api.ctl.state.worldFile,
      (f: unknown) => !f,
      30_000,
    );
    fs.writeFileSync(file, withObjects(["c"]));
    await inWorld(["c"]);
    fs.writeFileSync(file, text);
    await inWorld([]);
    await vscode.commands.executeCommand("fwSim.resume");
  });

  test("Remove (the item's menu, paused): r1 leaves the world and world.yaml", async () => {
    const [r1] = api.views.instances.getChildren();
    await vscode.commands.executeCommand("fwSim.pause");
    await vscode.commands.executeCommand("fwSim.removeInstance", r1);
    await until(
      "no robots",
      () => api.views.instances.getChildren().length,
      (n: number) => n === 0,
      30_000,
    );
  });

  test("Stop: stopped again", async () => {
    await vscode.commands.executeCommand("fwSim.stop");
    assert.strictEqual(api.ctl.state.phase, "stopped");
    assert.match(api.bar.text, /sim stopped/);
  });
});
