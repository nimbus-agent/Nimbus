import { readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { PlatformInitError } from "../platform/errors.ts";
import { syncFolder } from "../platform/open-file.ts";
import {
  hasUnterminatedString,
  isTableHeader,
  parseString,
  stripComment,
} from "./toml-primitives.ts";
import { writeUtf8FileAtomicReplace } from "./toml-section-writer.ts";

/** Where the sealed vault's key comes from. Nimbus never makes or stores it. */
export type SealedKeySource =
  | { readonly kind: "key-file"; readonly path: string }
  | { readonly kind: "systemd-credential" }
  /** Asked for in a terminal at every start, and handed over on a pipe. */
  | { readonly kind: "passphrase" };

export type VaultBackend =
  | { readonly kind: "system" }
  | { readonly kind: "sealed-file"; readonly source: SealedKeySource };

const SECTION = "[vault]";
const KEYS: ReadonlySet<string> = new Set(["backend", "key_file", "key_source"]);

function bad(file: string, why: string): never {
  throw new PlatformInitError(
    `${file} [vault]: ${why}. Nimbus does not start on another credential store instead.`,
  );
}

/** Whether the header `t` opens `[vault]`. Refuses a table under it, which nothing here reads. */
function opensVault(file: string, t: string): boolean {
  const name = t.replaceAll(/[\s"']/g, "");
  if (name !== SECTION && /^\[+vault[.\]]/.test(name))
    bad(file, `${t} is not a table Nimbus knows`);
  return name === SECTION;
}

/** Refuses a line that means `[vault]` in a form this reader does not take. */
function refuseNearMiss(file: string, t: string, inside: boolean): void {
  // `[vault` and `[vault] x` are headers gone wrong: skipping one would mean the system store.
  if (/^\[+\s*["']?vault(?![\w-])/.test(t)) bad(file, `${t} is not a table header`);
  // `vault.backend = ...` and `vault = {...}` say the same thing in another form.
  if (!inside && /^["']?vault["']?\s*[.=]/.test(t)) bad(file, "write it as a [vault] table");
}

function addEntry(file: string, found: Map<string, string>, t: string, line: string): void {
  const [, key, value] = /^([a-z_]+)\s*=\s*(".*"|'[^'"]*')$/.exec(t) ?? [];
  if (key === undefined || value === undefined || hasUnterminatedString(line)) {
    bad(file, 'a line is not key = "value"');
  }
  if (!KEYS.has(key)) bad(file, `${key} is not a key Nimbus knows`);
  if (found.has(key)) bad(file, `${key} is there twice`);
  found.set(key, value.startsWith("'") ? value.slice(1, -1) : parseString(value));
}

/** The entries of `[vault]` in `text`, or null when there is no such table. Strict on purpose. */
function vaultEntries(file: string, text: string): Map<string, string> | null {
  let found: Map<string, string> | null = null;
  let inside = false;
  for (const line of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
    const t = stripComment(line).trim();
    if (t === "") continue;
    if (isTableHeader(t)) {
      inside = opensVault(file, t);
      if (inside && found !== null) bad(file, "the table is there twice");
      if (inside) found = new Map();
      continue;
    }
    refuseNearMiss(file, t, inside);
    if (inside && found !== null) addEntry(file, found, t, line);
  }
  return found;
}

function readText(path: string, file: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    const code = e !== null && typeof e === "object" && "code" in e ? String(e.code) : "error";
    if (code === "ENOENT") return null;
    throw new PlatformInitError(
      `${file} cannot be read (${code}), so Nimbus cannot tell which credential store to open.`,
    );
  }
}

function sourceOf(file: string, entries: ReadonlyMap<string, string>): SealedKeySource {
  const path = entries.get("key_file");
  const named = entries.get("key_source");
  if ((path === undefined) === (named === undefined)) {
    bad(file, "give either key_file or key_source, and not both");
  }
  if (path !== undefined) {
    if (!isAbsolute(path)) bad(file, "key_file must be an absolute path");
    return { kind: "key-file", path };
  }
  if (named !== "systemd-credential" && named !== "passphrase") {
    bad(file, 'key_source can only be "systemd-credential" or "passphrase"');
  }
  return { kind: named };
}

/** A profile layer cannot choose the store. Saying so beats ignoring the line. */
function refuseInProfiles(configDir: string): void {
  let names: string[];
  try {
    names = readdirSync(configDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "nimbus.toml" || !/^nimbus\..+\.toml$/.test(name)) continue;
    const text = readText(join(configDir, name), name);
    if (text !== null && vaultEntries(name, text) !== null) {
      bad(name, "the credential store is chosen in nimbus.toml only, not in a profile");
    }
  }
}

/**
 * Which credential store this install uses. Read from the BASE `nimbus.toml` alone, never from the
 * layered config, so no role pack or profile can pick it. Unlike every other section reader this one
 * never falls back: a typo here would otherwise open the wrong store and show every credential as
 * missing (I71).
 */
export function readVaultBackend(configDir: string): VaultBackend {
  refuseInProfiles(configDir);
  const file = "nimbus.toml";
  const text = readText(join(configDir, file), file);
  const entries = text === null ? null : vaultEntries(file, text);
  if (entries === null) return { kind: "system" };
  if (entries.get("backend") !== "sealed-file") bad(file, 'backend can only be "sealed-file"');
  return { kind: "sealed-file", source: sourceOf(file, entries) };
}

/**
 * Adds the whole `[vault]` table in one write, so no crash leaves half of it. Only for a config
 * `readVaultBackend` has just read as having no such table.
 */
export function writeSealedVaultTable(configDir: string, source: SealedKeySource): void {
  const file = "nimbus.toml";
  const old = readText(join(configDir, file), file) ?? "";
  const eol = old.includes("\r\n") ? "\r\n" : "\n";
  const key =
    source.kind === "key-file" ? `key_file = "${source.path}"` : `key_source = "${source.kind}"`;
  const before = old.trim() === "" ? "" : `${old.trimEnd()}${eol}${eol}`;
  writeUtf8FileAtomicReplace(
    join(configDir, file),
    `${before}${[SECTION, 'backend = "sealed-file"', key].join(eol)}${eol}`,
  );
  syncFolder(configDir);
}

/**
 * Prepares `key_file` to name `next` in place of `old`, leaving every other byte. Everything that can
 * refuse does so here; the function it returns only writes, so a store is never re-keyed for a config
 * that then cannot follow it.
 */
export function prepareVaultKeyFileChange(
  configDir: string,
  old: string,
  next: string,
): () => void {
  const file = "nimbus.toml";
  const lines = (readText(join(configDir, file), file) ?? "").split("\n");
  let inside = false;
  const changed = lines.map((line) => {
    const t = stripComment(line.replace(/^\uFEFF/, "")).trim();
    if (isTableHeader(t)) inside = t.replaceAll(/[\s"']/g, "") === SECTION;
    if (!inside || !/^key_file\s*=/.test(t)) return line;
    // `t` has no comment, so it says which quotes the value has; the first match is the value.
    const value = t.includes(`"${old}"`) ? `"${old}"` : `'${old}'`;
    return line.replace(value, () => `"${next}"`);
  });
  const text = changed.join("\n");
  const entries = vaultEntries(file, text);
  if (entries?.get("key_file") !== next) {
    bad(file, "key_file could not be changed; name the new file there by hand");
  }
  return () => {
    writeUtf8FileAtomicReplace(join(configDir, file), text);
    syncFolder(configDir);
  };
}
