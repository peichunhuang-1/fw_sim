// The extension's pages in a plain browser. A page is its real panel (src/) with the "vscode" stand-in under it, and
// this server is VS Code's webview channel: what the panel posts goes to the page, what the page says to the panel.
// Playwright's tests (*.spec.ts) and Bombadil's runs (explore.ts) open the pages here.

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { showImportPanel } from "../../src/authoring/import_panel";
import { WorldEditor } from "../../src/editor/world_editor";
import { Robots } from "../../src/robots";
import { resolvePythonBin } from "../../src/runtime/local_runtime";
import { DEFAULTS } from "../../src/settings";
import type { InspectResult } from "../../src/shared/webview_protocol";
import { ui } from "../../src/ui/dialogs";
import { Viewers } from "../../src/viewer";
import { loadWorld } from "../../src/world/io";
import { WorldController } from "../../src/world_controller";
import { commands, type FakePanel, panels, settings } from "../vscode_stub";

export const REPO = path.resolve(__dirname, "../../../..");
const PYTHON = process.env.FW_SIM_TEST_PYTHON ?? "";

/** Why the mock world cannot run here, if it cannot: the Python there is lacks a package of the world server's. */
export const mockProblem = ((): string | undefined => {
  const python = resolvePythonBin({ ...DEFAULTS, pythonPath: PYTHON }, path.join(REPO, "world"), "mock");
  const r = spawnSync(python, ["-c", "import numpy, yaml"], { encoding: "utf8" });
  const problem = r.status === 0 ? undefined : `${python}: ${r.stderr?.trim().split("\n").at(-1) ?? r.error?.message}`;
  if (problem && process.env.CI) throw new Error(`mock backend required in CI: ${problem}`);
  return problem;
})();

/** The first of a few ports for the world of the test worker with this index (its control port, then its views').
 * Below 32768: from there on Linux gives them to outgoing connections, and a world cannot start on one that has been
 * such a connection's in the last minute. */
export const freePort = (worker: number): number => 28_800 + 20 * worker;

/** The page's end of the channel: acquireVsCodeApi, and the panel's messages as VS Code gives them. `handled` counts the
 * ones the page is done with. */
const CHANNEL = `
  window.handled = 0;
  window.addEventListener("message", () => setTimeout(() => window.handled++));
  let state, last = Promise.resolve();
  window.acquireVsCodeApi = () => ({
    postMessage: (m) => { const body = JSON.stringify(m); last = last.then(() => fetch("/said", { method: "POST", body })); },
    getState: () => state ?? JSON.parse(sessionStorage.state ?? "null") ?? undefined,
    setState: (s) => { state = s; sessionStorage.state = JSON.stringify(s); },
  });
  const revive = (_k, v) => typeof v?.$bytes === "string" ? Uint8Array.from(atob(v.$bytes), (c) => c.charCodeAt(0)) : v;
  const channel = new EventSource("/posted");
  channel.onmessage = (e) => window.postMessage(JSON.parse(e.data, revive), "*");
  channel.addEventListener("test", (e) => { window.test = JSON.parse(e.data); });
`;

/** What VS Code puts before a page's own styles and moves things by (its webview/browser/pre/index.html). */
const DEFAULT_STYLE = `<style>@layer vscode-default {
  body { overscroll-behavior-x: none; font-size: 13px; margin: 0; padding: 0 20px; }
  img, video { max-width: 100%; max-height: 100%; }
}</style>`;

export type Said = { type: string } & Record<string, unknown>;

/** One panel's page at `url`. Loading it opens the panel (again), as a user who opens it in VS Code. */
export class PageServer {
  /** What the page said, in its order. */
  readonly said: Said[] = [];
  panel: FakePanel | undefined;
  url = "";
  private channel: http.ServerResponse | undefined;
  private delivered = 0;
  private readonly server = http.createServer((req, res) => void this.answer(req, res));

  /** The panel's turn: what it is yet to deal with, in the page's order, where it gets one at a time. */
  private turn = Promise.resolve();

  /** `heard`: called for each message of the page's, before the panel gets it; `handled`: once the panel has dealt with
   * it, all that it does of it done. `oneAtATime`: the panel gets each one when it has dealt with those before, so that
   * what it did of one, and told of it, is known by `handled`; as VS Code gives them, they come as they are said. */
  constructor(
    private readonly open: () => void,
    private readonly heard: (m: Said) => void = () => {},
    private readonly handled: (m: Said) => void = () => {},
    private readonly oneAtATime = false,
  ) {}

  async listen(port = 0): Promise<this> {
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}/`;
    return this;
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (req.url === "/") {
      this.panel?.dispose();
      this.channel = undefined;
      this.delivered = 0;
      this.open();
      const panel = (this.panel = panels[panels.length - 1]);
      panel.take = () => this.deliver();
      const html = panel.webview.html;
      const nonce = /<script nonce="([^"]+)"/.exec(html)?.[1] ?? "";
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
      res.end(
        html
          .replace("<head>", `<head>${DEFAULT_STYLE}`)
          .replace(/connect-src (?:'none')?/, "connect-src 'self' ") // for the channel
          .replace("<script nonce", () => `<script nonce="${nonce}">${CHANNEL}</script><script nonce`),
      );
    } else if (req.url === "/posted") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" }).flushHeaders();
      this.channel = res;
      void this.deliver();
    } else if (req.url === "/said") {
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(chunk as Buffer);
      const m = JSON.parse(Buffer.concat(body).toString()) as Said;
      this.said.push(m);
      this.heard(m);
      const say = () =>
        (this.panel?.say(m) ?? Promise.resolve()).then(
          () => this.handled(m),
          () => this.handled(m),
        );
      if (this.oneAtATime) this.turn = this.turn.then(say);
      else void say();
      res.writeHead(204).end();
    } else {
      res.writeHead(404).end();
    }
  }

  /** Sends the page what the panel has posted since it was opened and the page has not got; true once it is sent. */
  private async deliver(): Promise<boolean> {
    const { channel, panel } = this;
    if (!channel || !panel) return false;
    const bytes = (_key: string, v: unknown) =>
      v instanceof Uint8Array ? { $bytes: Buffer.from(v).toString("base64") } : v;
    let sent = Promise.resolve();
    for (; this.delivered < panel.posted.length; this.delivered++) {
      const event = `data: ${JSON.stringify(panel.posted[this.delivered], bytes)}\n\n`;
      sent = new Promise<void>((r) => channel.write(event, () => r()));
    }
    await sent;
    return true;
  }

  /** Puts `data` in the page as window.test. */
  test(data: unknown): void {
    this.channel?.write(`event: test\ndata: ${JSON.stringify(data)}\n\n`);
  }

  /** How many messages the page has been sent since it was loaded. */
  get sent(): number {
    return this.delivered;
  }

  of(type: string): Said[] {
    return this.said.filter((m) => m.type === type);
  }

  /** Lets go of what was said and sent so far, which in a long use of the page would fill the memory. */
  forget(): void {
    this.said.length = 0;
    this.panel?.posted.fill({}, 0, this.delivered);
  }

  close(): void {
    this.panel?.dispose();
    this.server.closeAllConnections();
    this.server.close();
  }
}

/** A world.yaml in a folder of its own, and the extension's controller on it, for the mock backend: the default is Isaac
 * Sim, and closing that would stop the container of a world the developer has running. `assets`: with tests/fixtures'. */
export class TestWorld {
  readonly folder = fs.mkdtempSync(path.join(os.tmpdir(), "fw-ui-"));
  readonly file = path.join(this.folder, "world.yaml");
  /** What the extension told the user in dialogs, and wrote to its log. */
  readonly told: string[] = [];
  readonly log: string[] = [];
  /** What the extension asked of the world's server that this did not do; how many of its questions have no answer yet. */
  readonly refused: string[] = [];
  private asking = 0;
  readonly ctl: WorldController;
  readonly robots: Robots;
  private readonly storeData = new Map<string, unknown>();
  readonly store = {
    get: <T>(key: string, def?: T): T => (this.storeData.has(key) ? (this.storeData.get(key) as T) : (def as T)),
    update: async (key: string, value: unknown) => {
      if (value === undefined) this.storeData.delete(key);
      else this.storeData.set(key, value);
    },
  };
  private readonly savedSettings: Record<string, unknown>;
  private readonly savedAssetsDir: string | undefined;
  private readonly savedUi: typeof ui;
  private readonly savedExec: typeof commands.executeCommand;

  constructor(yaml: string, assets = false) {
    this.savedSettings = { ...settings };
    this.savedAssetsDir = process.env.FW_ASSETS_DIR;
    this.savedUi = { ...ui };
    this.savedExec = commands.executeCommand;
    fs.writeFileSync(this.file, yaml);
    const assetsRoot = path.join(this.folder, "no-global-libraries");
    Object.assign(settings, { backend: "mock", pythonPath: PYTHON, assetsRoot });
    process.env.FW_ASSETS_DIR = path.join(this.folder, "assets");
    fs.cpSync(path.join(REPO, "examples", "rover"), path.join(this.folder, "assets", "robots", "rover"), {
      recursive: true,
    });
    if (assets) {
      const libraries = path.join(REPO, "tests", "fixtures", "assets", "libraries");
      fs.cpSync(libraries, path.join(this.folder, "libraries"), { recursive: true });
    }
    for (const kind of ["info", "warn", "error"] as const) {
      ui[kind] = async (text: string) => {
        this.told.push(`${kind}: ${text}`);
        return undefined;
      };
    }
    const out = { appendLine: (line: string) => void this.log.push(line), show: () => undefined };
    this.ctl = new WorldController(path.join(REPO, "world"), out as never, () => [this.folder]);
    const request = this.ctl.request.bind(this.ctl);
    this.ctl.request = async <T>(command: string, ...rest: [Record<string, unknown>?, number?]) => {
      this.asking++;
      try {
        return await request<T>(command, ...rest);
      } catch (e) {
        this.refused.push(`${command}: ${String(e)}`);
        throw e;
      } finally {
        this.asking--;
      }
    };
    this.ctl.chosen = this.file;
    this.ctl.state.worldFile = this.file;
    this.robots = new Robots(this.ctl, (msg) => void ui.warn(msg));
    commands.executeCommand = async (command: unknown) => {
      if (command === "fwSim.pause") await this.ctl.request("pause");
      if (command === "fwSim.resume") await this.ctl.resume();
      return undefined;
    };
  }

  editor(): WorldEditor {
    return new WorldEditor(
      this.ctl,
      this.robots,
      { appendLine: (line: string) => void this.log.push(line) } as never,
      this.store,
    );
  }

  viewers(): Viewers {
    const editor = this.editor();
    return new Viewers(
      this.ctl,
      (line) => void this.log.push(line),
      (...where) => editor.saveView(...where),
    );
  }

  /** world.yaml as it is now. */
  get now() {
    return loadWorld(this.file);
  }

  get yaml(): string {
    return fs.readFileSync(this.file, "utf8");
  }

  /** Starts it, with the first of the control and view ports it may use. */
  async start(port: number): Promise<void> {
    Object.assign(settings, { controlPort: port, viewPort: port + 1, startPaused: true });
    await this.ctl.start();
  }

  /** Waits until the last edit is done: nothing is asked of the world for a while. */
  async idle(): Promise<void> {
    for (let quiet = 0; quiet < 5; quiet = this.asking ? 0 : quiet + 1) await new Promise((r) => setTimeout(r, 20));
  }

  async close(): Promise<void> {
    if (this.ctl.running) {
      await this.idle();
      await this.ctl.stop();
    }
    this.ctl.dispose();
    for (const k of Object.keys(settings)) delete settings[k];
    Object.assign(settings, this.savedSettings);
    if (this.savedAssetsDir === undefined) delete process.env.FW_ASSETS_DIR;
    else process.env.FW_ASSETS_DIR = this.savedAssetsDir;
    Object.assign(ui, this.savedUi);
    commands.executeCommand = this.savedExec;
    fs.rmSync(this.folder, { recursive: true, force: true });
  }
}

/** A view of `world`. */
export function viewerPage(world: TestWorld, name: string): PageServer {
  const viewers = world.viewers();
  return new PageServer(() => viewers.open(name));
}

/** The import dialog; `chosen` is what it answers. */
export function importPage(
  inspected: InspectResult,
  reinspect: Parameters<typeof showImportPanel>[1],
): { page: PageServer; chosen: () => ReturnType<typeof showImportPanel> } {
  let chosen: ReturnType<typeof showImportPanel>;
  const page = new PageServer(() => void (chosen = showImportPanel(inspected, reinspect)));
  return { page, chosen: () => chosen };
}
