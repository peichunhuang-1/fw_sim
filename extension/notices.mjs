// The licenses of the npm packages the .vsix ships: esbuild's metafiles of the bundles in it say which files of
// node_modules went in; for each package, its name, version, license and the text of its license file(s). Written to
// dist/THIRD_PARTY_NOTICES.txt, which scripts/package.sh checks is in the .vsix. As fw's fw/shared/notices.mjs.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

// node_modules/<name>/... or node_modules/@scope/<name>/... (the last node_modules on the path: nested copies count)
function packageDir(input) {
  const parts = input.split(/[\\/]/);
  const i = parts.lastIndexOf("node_modules");
  if (i < 0) return null;
  const n = parts[i + 1]?.startsWith("@") ? 3 : 2;
  return parts.slice(0, i + n).join("/");
}

export function writeNotices(metafiles, outFile, extra = []) {
  const dirs = new Set(extra);
  for (const meta of metafiles) {
    for (const input of Object.keys(meta.inputs)) {
      const dir = packageDir(input);
      if (dir) dirs.add(dir);
    }
  }
  const entries = [...dirs].map((dir) => {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    const files = readdirSync(dir)
      .filter((f) => /^(licen[cs]e|copying|notice)/i.test(f))
      .sort();
    const license = typeof pkg.license === "string" ? pkg.license : (pkg.license?.type ?? "(none given)");
    return {
      name: pkg.name,
      version: pkg.version,
      license,
      texts: files.map((f) => readFileSync(path.join(dir, f), "utf8").trim()),
    };
  });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const missing = entries.filter((e) => e.texts.length === 0).map((e) => e.name);
  if (missing.length)
    throw new Error(`no license file in: ${missing.join(", ")}: name its text in extension/notices.mjs`);
  const rule = "=".repeat(78);
  const out = [
    "Third-party software in this extension, with the license of each.",
    "The extension itself is under the GNU General Public License version 3 only (LICENSE.txt).",
    "",
    ...entries.flatMap((e) => [
      rule,
      `${e.name} ${e.version} (${e.license})`,
      rule,
      "",
      ...e.texts.flatMap((t) => [t, ""]),
    ]),
  ];
  writeFileSync(outFile, out.join("\n"));
  return entries.length;
}
