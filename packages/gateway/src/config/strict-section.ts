/**
 * Reading a config section that is taken whole or refused whole. For a section that decides what
 * leaves the machine or what counts as a violation, a dropped line would change the meaning without
 * a word, so an unknown key, a line that is not `key = value` or a damaged header is an error.
 */
import { getLayeredConfig, layerReadError, sectionFallbackSink } from "./layered-config.ts";
import type { EffectiveSection } from "./layered-merge.ts";

/** Why the section was refused, worded for the owner. */
export class StrictSectionError extends Error {}

/** The section's table; each key is one line. */
export function strictTable(
  section: EffectiveSection,
  what: string,
  known: readonly string[],
): Record<string, unknown> {
  for (const { raw } of section.passthrough) {
    const line = raw.trim();
    if (line !== "" && !line.startsWith("#")) {
      throw new StrictSectionError(`${what}: not a key = value line: ${line.slice(0, 120)}`);
    }
  }
  const text = section.entries.map((e) => `${e.key} = ${e.valRaw}`).join("\n");
  let table: Record<string, unknown>;
  try {
    table = Bun.TOML.parse(text) as Record<string, unknown>;
  } catch (e) {
    throw new StrictSectionError(`${what}: not valid TOML (${(e as Error).message})`);
  }
  const unknown = Object.keys(table).find((k) => !known.includes(k));
  if (unknown !== undefined) {
    throw new StrictSectionError(`${what}: unknown key "${unknown}" (known: ${known.join(", ")})`);
  }
  return table;
}

/** A list of strings each accepted by `ok`, without repeats when compared by `keyOf`. */
export function strictStrings(
  value: unknown,
  what: string,
  rule: { readonly max: number; readonly ok: (v: string) => boolean; readonly expected: string },
  keyOf: (v: string) => string = (v) => v,
): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new StrictSectionError(`${what} must be a list of strings`);
  if (value.length > rule.max) {
    throw new StrictSectionError(`${what}: at most ${String(rule.max)} entries`);
  }
  const seen = new Set<string>();
  for (const v of value as unknown[]) {
    if (typeof v !== "string" || !rule.ok(v)) {
      throw new StrictSectionError(
        `${what}: ${JSON.stringify(v).slice(0, 80)} is not ${rule.expected}`,
      );
    }
    if (seen.has(keyOf(v))) throw new StrictSectionError(`${what}: ${v} is listed twice`);
    seen.add(keyOf(v));
  }
  return value as string[];
}

/**
 * The sections of `name` (`name` itself and `name.*`), from the layered config. A header line that
 * names the section but is damaged is refused, never skipped.
 */
export function strictSections(
  sections: readonly EffectiveSection[],
  name: string,
): readonly (EffectiveSection & { readonly header: string })[] {
  const out: (EffectiveSection & { header: string })[] = [];
  for (const s of sections) {
    const damaged = s.malformed?.trim();
    if (damaged?.replace(/^\[{1,2}\s*["']?/, "").startsWith(name)) {
      throw new StrictSectionError(`malformed section header ${damaged.slice(0, 120)}`);
    }
    const { header } = s;
    if (header === name || header?.startsWith(`${name}.`)) out.push({ ...s, header });
  }
  return out;
}

export type StrictConfig<T> =
  | { readonly kind: "ok"; readonly config: T }
  | { readonly kind: "error"; readonly message: string };

/** `read` over the layered config; a refusal is recorded (`nimbus config explain`) and returned. */
export function loadStrictConfig<T>(
  configDir: string,
  name: string,
  read: (sections: readonly EffectiveSection[]) => T,
): StrictConfig<T> {
  const refused = (message: string): StrictConfig<T> => {
    sectionFallbackSink(configDir, name)(`refused: ${message}`);
    return { kind: "error", message };
  };
  const readError = layerReadError(configDir);
  if (readError !== undefined) return refused(readError);
  try {
    return { kind: "ok", config: read(getLayeredConfig(configDir).snapshot().doc.sections) };
  } catch (e) {
    if (e instanceof StrictSectionError) return refused(e.message);
    throw e;
  }
}
