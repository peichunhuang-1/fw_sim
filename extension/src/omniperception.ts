// External OmniPerception Livox scan-table cache & lazy downloader (zero vscode dependency).
// Keeps the ~43 MB `.npy` scan tables out of git and `.vsix` by storing one shared copy on the host
// (`~/.local/share/fw_sim/packages/omniperception`) and bind-mounting it read-only into all containers.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type LIVOX_PATTERNS } from "./shared/constants";
import { type Robot } from "./shared/types";

export const OMNIPERCEPTION_REPO = "https://github.com/aCodeDog/OmniPerception";
export const OMNIPERCEPTION_COMMIT = "a1059ae3ffb91ebea2854f8633a28027a0477d1c";
export const OMNIPERCEPTION_RAW_BASE =
  `https://raw.githubusercontent.com/aCodeDog/OmniPerception/${OMNIPERCEPTION_COMMIT}` +
  `/LidarSensor/LidarSensor/sensor_pattern/sensor_lidar/scan_mode`;

export interface LivoxTableSpec {
  readonly filename: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export const LIVOX_TABLES: Record<(typeof LIVOX_PATTERNS)[number], LivoxTableSpec> = {
  mid360: {
    filename: "mid360.npy",
    sha256: "9fa0165576f0060488254f04bd647a891004d4f4faa6e9b03b69d830c117c9a3",
    sizeBytes: 6400128,
  },
  avia: {
    filename: "avia.npy",
    sha256: "2054fc915ad5e141d366b62d039eaa3ae936c437f65f5d1b926046d06b239f31",
    sizeBytes: 7680128,
  },
  horizon: {
    filename: "horizon.npy",
    sha256: "bf7706c899b0c253e75054c799f2cf94161e9d1c9e8fed9aad0f46f20d839399",
    sizeBytes: 7680128,
  },
  hap: {
    filename: "HAP.npy",
    sha256: "0a1552624f3f377aa6daeff0e69797d00cd6089a4cc646a16f19868048623825",
    sizeBytes: 8388728,
  },
  mid40: {
    filename: "mid40.npy",
    sha256: "87e0b43474689af940943d4daa8e026175349f7149ee85d56795b54c1a2c1973",
    sizeBytes: 3200128,
  },
  mid70: {
    filename: "mid70.npy",
    sha256: "fed2a4eda89bd74173b7ba4c3eb8f001bb55394cdc3945e02b3880b436f4150e",
    sizeBytes: 3200128,
  },
  tele: {
    filename: "tele.npy",
    sha256: "3a5d0240fdafd95d7ebe34caee421dcbd9cb5c86f72b3ea87f59ea1065b8bd35",
    sizeBytes: 7680128,
  },
};

export type LivoxPatternName = keyof typeof LIVOX_TABLES;

export function defaultOmniPerceptionDir(home = os.homedir()): string {
  return (
    process.env.FW_SIM_OMNIPERCEPTION_DIR || path.join(home, ".local", "share", "fw_sim", "packages", "omniperception")
  );
}

export function isLivoxPattern(pattern: unknown): pattern is LivoxPatternName {
  return typeof pattern === "string" && pattern.trim().toLowerCase() in LIVOX_TABLES;
}

/** Unique sorted Livox pattern names declared by `robots`' lidar sensors. */
export function requiredLivoxPatterns(robots: Iterable<Robot>): LivoxPatternName[] {
  const needed = new Set<LivoxPatternName>();
  for (const r of robots) {
    for (const entry of Object.values(r.sensors)) {
      if (entry.kind !== "lidar") continue;
      if (typeof entry.pattern === "string") {
        const key = entry.pattern.trim().toLowerCase();
        if (key in LIVOX_TABLES) needed.add(key as LivoxPatternName);
      }
    }
  }
  return [...needed].sort();
}

export function scanModeFilePath(pattern: LivoxPatternName, cacheDir = defaultOmniPerceptionDir()): string {
  return path.join(cacheDir, "scan_mode", LIVOX_TABLES[pattern].filename);
}

export function missingLivoxPatterns(
  patterns: Iterable<LivoxPatternName>,
  cacheDir = defaultOmniPerceptionDir(),
): LivoxPatternName[] {
  const out: LivoxPatternName[] = [];
  for (const p of patterns) {
    const file = scanModeFilePath(p, cacheDir);
    if (!fs.existsSync(file) || fs.statSync(file).size === 0) out.push(p);
  }
  return out;
}

export interface FetchLivoxOptions {
  cacheDir?: string;
  urlBase?: string;
  verifySha256?: boolean;
  signal?: AbortSignal;
  onProgress?: (pattern: LivoxPatternName, done: number, total: number) => void;
}

function writeManifest(cacheDir: string): void {
  const manifest = path.join(cacheDir, "manifest.json");
  if (fs.existsSync(manifest)) return;
  try {
    fs.writeFileSync(
      manifest,
      JSON.stringify(
        {
          source: OMNIPERCEPTION_REPO,
          commit: OMNIPERCEPTION_COMMIT,
          attribution: "aCodeDog/OmniPerception (CoRL 2025)",
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );
  } catch {
    // non-fatal metadata write
  }
}

/** Downloads one Livox scan table to `<cacheDir>/scan_mode/<filename>`, checking SHA-256 atomically. */
export async function fetchLivoxPattern(pattern: LivoxPatternName, opts: FetchLivoxOptions = {}): Promise<string> {
  const spec = LIVOX_TABLES[pattern];
  const cacheDir = opts.cacheDir ?? defaultOmniPerceptionDir();
  const targetDir = path.join(cacheDir, "scan_mode");
  const target = path.join(targetDir, spec.filename);
  const verify = opts.verifySha256 ?? true;

  if (fs.existsSync(target) && fs.statSync(target).size > 0) {
    return target;
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const base = (opts.urlBase ?? OMNIPERCEPTION_RAW_BASE).replace(/\/+$/, "");
  const url = `${base}/${spec.filename}`;
  const tmp = path.join(targetDir, `.${spec.filename}.tmp.${process.pid}.${Date.now()}`);

  const resp = await fetch(url, {
    signal: opts.signal,
    headers: { "User-Agent": "fw-sim-omniperception/1" },
  });
  if (!resp.ok) {
    throw new Error(`failed to download ${spec.filename} from ${url}: HTTP ${resp.status}`);
  }

  const hash = crypto.createHash("sha256");
  const fd = fs.openSync(tmp, "w");
  try {
    const reader = resp.body?.getReader();
    if (!reader) {
      const buf = Buffer.from(await resp.arrayBuffer());
      hash.update(buf);
      fs.writeSync(fd, buf);
    } else {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        hash.update(buf);
        fs.writeSync(fd, buf);
      }
    }
    fs.closeSync(fd);
    const digest = hash.digest("hex");
    if (verify && digest !== spec.sha256) {
      throw new Error(`SHA-256 mismatch for ${spec.filename}: expected ${spec.sha256}, got ${digest}`);
    }
    fs.renameSync(tmp, target);
  } catch (e) {
    try {
      fs.closeSync(fd);
    } catch {
      // already closed
    }
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore cleanup error
    }
    throw e;
  }
  writeManifest(cacheDir);
  return target;
}

/** Downloads all missing Livox scan tables needed by `patterns` once into `cacheDir`. */
export async function ensureLivoxPatterns(
  patterns: Iterable<LivoxPatternName>,
  opts: FetchLivoxOptions = {},
): Promise<LivoxPatternName[]> {
  const cacheDir = opts.cacheDir ?? defaultOmniPerceptionDir();
  const missing = missingLivoxPatterns(patterns, cacheDir);
  let done = 0;
  for (const p of missing) {
    opts.onProgress?.(p, done, missing.length);
    await fetchLivoxPattern(p, { ...opts, cacheDir });
    done += 1;
    opts.onProgress?.(p, done, missing.length);
  }
  return missing;
}
