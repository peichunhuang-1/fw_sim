// What the commands that import models tell the user of how it came out.

import type * as vscode from "vscode";
import { count } from "../shared/format";
import { ui } from "../ui/dialogs";

/** What the authoring tools answer of an asset that they have made. */
export interface ImportedAsset {
  ref: string;
  dir: string;
  bbox: number[];
  views?: string;
  moves?: { name: string }[];
  warnings?: string[];
}

const warningsOf = ({ ref, warnings = [] }: Pick<ImportedAsset, "ref" | "warnings">): string[] =>
  warnings.map((it) => `${ref}: ${it}`);

/** Tells of one asset, and of what its import warns of, but for what has been `said` before; returns the action that is
 * picked. */
export function tellOfOne(
  out: vscode.OutputChannel,
  text: string,
  made: Pick<ImportedAsset, "ref" | "warnings">,
  actions: string[],
  said: readonly string[] = [],
): Thenable<string | undefined> {
  for (const line of warningsOf(made)) out.appendLine(line);
  const news = (made.warnings ?? []).filter((it) => !said.includes(it));
  return news.length ? ui.warn(`${text}: ${news.join("; ")}`, ...actions) : ui.info(text, ...actions);
}

/** Tells of many assets, and of those that were not made. What there is to know of each is in the log. */
export async function tellOfMany(
  out: vscode.OutputChannel,
  text: string,
  made: readonly ImportedAsset[],
  not: readonly { name: string; why: string }[],
  failed = false,
): Promise<void> {
  const warned = made.flatMap(warningsOf);
  const lines = [...warned, ...not.map(({ name, why }) => `not ${name}: ${why}`)];
  for (const line of lines) out.appendLine(line);
  const names = not.slice(0, 5).map(({ name }) => name);
  const rest = not.length > names.length ? ` and ${not.length - names.length} more` : "";
  const but = [
    ...(names.length ? [`but not ${names.join(", ")}${rest}`] : []),
    ...(warned.length ? [`with ${count(warned.length, "warning")}`] : []),
  ];
  const tell = failed || warned.length ? ui.warn : ui.info;
  if (await tell([text, ...but].join(", "), ...(lines.length ? ["Show log"] : []))) out.show(true);
}
