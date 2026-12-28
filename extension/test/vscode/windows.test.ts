// The world and its windows: each run of this file is one VS Code that opens, does its part (FW_SIM_WINDOW) and closes;
// run.ts looks at the world's container in between.
import * as assert from "node:assert";
import * as path from "node:path";
import * as vscode from "vscode";

const part = process.env.FW_SIM_WINDOW!;

suite(`a window that ${part}`, () => {
  let api: any;

  const until = async (what: string, ok: () => boolean, ms = 180_000) => {
    const end = Date.now() + ms;
    while (!ok()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(api.ctl.state.phase)}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  const row = (label: string): vscode.TreeItem | undefined =>
    api.views.world.getChildren().find((i: vscode.TreeItem) => i.label === label);
  const limit = async () => (await api.ctl.request("status")).alone_limit;
  const keep = async (on: boolean) => {
    await vscode.workspace.getConfiguration("fwSim").update("keepRunning", on, vscode.ConfigurationTarget.Global);
    await until("the checkbox", () => row("Keep running without a window")?.checkboxState === (on ? 1 : 0), 10_000);
  };

  suiteSetup(async () => {
    api = await vscode.extensions.getExtension("fw.fw-sim")!.activate();
    assert.notStrictEqual(api.ctl.state.config.containerName, "fw_sim_world", "never the user's world");
  });

  if (part === "starts") {
    test("a world that ends without a window", async () => {
      await vscode.commands.executeCommand("fwSim.start");
      await until("running", () => api.ctl.running);
      assert.strictEqual(await limit(), 30);
    });
  }

  if (part === "comes back") {
    test("the world is still there, and told to run on", async () => {
      await until("attached", () => api.ctl.running, 25_000);
      await keep(true);
      const end = Date.now() + 10_000;
      while ((await limit()) !== 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(await limit(), 0);
    });
  }

  if (part === "of another world") {
    test("it says whose world runs, and stops that only when told to", async () => {
      await until("elsewhere", () => api.ctl.state.phase === "elsewhere", 30_000);
      assert.strictEqual(path.basename(String(row("Stop the running world")?.description)), "yard");
      assert.ok(row("Stop it and start this window's world"));

      const asked: string[] = [];
      let agree = false;
      api.ui.confirm = async (text: string, yes: string) => {
        asked.push(text);
        return agree ? yes : undefined;
      };
      await vscode.commands.executeCommand("fwSim.start");
      await vscode.commands.executeCommand("fwSim.stop");
      assert.strictEqual(asked.length, 2);
      assert.strictEqual(api.ctl.state.phase, "elsewhere", "declined twice: yard's world runs");

      agree = true;
      await vscode.commands.executeCommand("fwSim.start");
      await until("running", () => api.ctl.running);
      assert.strictEqual(api.ctl.state.status.name, "field");
      assert.ok(!row("Stop the running world"));
      await keep(false);
      const end = Date.now() + 10_000;
      while ((await limit()) !== 30 && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
      assert.strictEqual(await limit(), 30);
    });
  }
});
