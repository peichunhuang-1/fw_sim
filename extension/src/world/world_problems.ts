// world.yaml's problems in the Problems panel: the world check (src/world/check.ts) each time world.yaml changes,
// each problem at the line of the object it names (an object inside a group or a layout at its own line).

import * as fs from "node:fs";
import * as vscode from "vscode";
import { readConfig } from "../config";
import { errorMessage } from "../shared/format";
import { type CheckResult, checkWorldFile, problemLine } from "./check";
import { type Diagnostic } from "./lint";

const SEVERITY: Record<Diagnostic["severity"], vscode.DiagnosticSeverity> = {
  error: vscode.DiagnosticSeverity.Error,
  warning: vscode.DiagnosticSeverity.Warning,
  info: vscode.DiagnosticSeverity.Information,
};

/** VS Code diagnostics for a check's answer on the world file's text. */
export function toDiagnostics(res: CheckResult, text: string): vscode.Diagnostic[] {
  const lines = text.split(/\r?\n/);
  const all = [...res.errors, ...(res.warnings ?? []), ...(res.info ?? [])];
  return all.map((d) => {
    const line = problemLine(text, d);
    const len = lines[line]?.length ?? 0;
    const diag = new vscode.Diagnostic(new vscode.Range(line, 0, line, len), d.message, SEVERITY[d.severity]);
    diag.source = "fw sim";
    diag.code = d.code;
    return diag;
  });
}

/** Keeps the Problems panel in step with the world file; `check()` runs it now and gives the answer. */
export class WorldProblems implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection("fw sim world");
  private file: string | undefined;

  /** backend: the one the world runs on (its models are checked for it). */
  update(file: string | undefined, backend?: string): CheckResult | undefined {
    if (this.file && this.file !== file) this.collection.delete(vscode.Uri.file(this.file));
    this.file = file;
    if (!file) return undefined;
    const cfg = readConfig();
    let res: CheckResult;
    try {
      res = checkWorldFile(file, {
        assetsRoot: cfg.assetsRoot,
        robotsRoot: cfg.robotsRoot || undefined,
        backend: backend ?? cfg.backend,
      });
    } catch (e) {
      res = {
        ok: false,
        file,
        errors: [{ severity: "error", code: "schema", message: errorMessage(e), objects: [] }],
      };
    }
    const uri = vscode.Uri.file(file);
    const open = vscode.workspace.textDocuments.find((d) => d.uri.fsPath === file);
    const text = open ? open.getText() : readText(file);
    this.collection.set(uri, toDiagnostics(res, text));
    return res;
  }

  dispose(): void {
    this.collection.dispose();
  }
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}
