/** Argv and the `--into` checks: everything refused before the gateway is asked. */

import { lstatSync, readdirSync, type Stats, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { assertCanonicalExtensionId, assertSafeExtensionId } from "@nimbus-dev/registry-format";
import { stripControlChars as clean } from "../../lib/strip-control-chars.ts";
import { publisherIdProblem, resolveExtensionId } from "../scaffold.ts";
import { CloneRefusal, errnoCode, errorMessage, optionalString, type Plan } from "./context.ts";

export const USAGE =
  "Usage: nimbus extension clone <id> [--registry <name>] [--version <v>] [--into <dir>] [--publisher <id>] [--json]\n";

const VALUE_FLAGS = new Set(["--registry", "--version", "--into", "--publisher"]);

// ---- phase 1: arguments and `--into` --------------------------------------------------------

interface RawArgs {
  id: string;
  flags: Map<string, string>;
  json: boolean;
}

export function parseArgs(args: readonly string[]): RawArgs | undefined {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--json") json = true;
    else if (VALUE_FLAGS.has(a)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith("--")) return undefined;
      flags.set(a, v);
      i += 1;
    } else if (a.startsWith("--")) return undefined;
    else positional.push(a);
  }
  const [id] = positional;
  if (id === undefined || positional.length !== 1) return undefined;
  return { id, flags, json };
}

/** `lstat` of `p`, or undefined when nothing is there (ENOENT, or ENOTDIR under a file). */
function lstatOrAbsent(p: string): Stats | undefined {
  try {
    return lstatSync(p);
  } catch (e) {
    const code = errnoCode(e);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new CloneRefusal(`cannot use ${clean(p)}: ${clean(errorMessage(e))}`, 2);
  }
}

function existingIntoMessage(into: string, st: Stats): string {
  const dir = clean(into);
  if (st.isSymbolicLink()) return `${dir} is a symbolic link`;
  if (st.isDirectory() && readdirSync(into).length === 0) {
    return `${dir} already exists; clone needs a new directory`;
  }
  return `${dir} already exists and is not empty`;
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** `--into` must not exist at all, and its parent must be a directory. Refuses (exit 2) otherwise. */
function checkInto(into: string): void {
  const st = lstatOrAbsent(into);
  if (st !== undefined) throw new CloneRefusal(existingIntoMessage(into, st), 2);
  if (!isDirectory(dirname(into))) {
    throw new CloneRefusal(`the parent of ${clean(into)} does not exist`, 2);
  }
}

function checkSourceId(id: string): string {
  try {
    assertSafeExtensionId(id);
    assertCanonicalExtensionId(id);
  } catch (e) {
    throw new CloneRefusal(clean(errorMessage(e)), 2);
  }
  return id.slice(id.lastIndexOf("/") + 1);
}

function newIdFor(name: string, publisher: string): string {
  const problem = publisherIdProblem(publisher);
  if (problem !== undefined) throw new CloneRefusal(problem, 2);
  try {
    return resolveExtensionId(name, publisher);
  } catch (e) {
    throw new CloneRefusal(clean(errorMessage(e)), 2);
  }
}

export function buildPlan(raw: RawArgs, cwd: string): Plan {
  const name = checkSourceId(raw.id);
  const publisher = raw.flags.get("--publisher");
  const newId = publisher === undefined ? undefined : newIdFor(name, publisher);
  const into = resolve(cwd, raw.flags.get("--into") ?? name);
  checkInto(into);
  return {
    id: raw.id,
    ...optionalString("registry", raw.flags.get("--registry")),
    ...optionalString("version", raw.flags.get("--version")),
    into,
    ...optionalString("publisher", publisher),
    ...optionalString("newId", newId),
    json: raw.json,
  };
}
