import { normalizeTerm } from "../glossary/term-normalize.ts";
import { errorText } from "../util/error-text.ts";
import {
  layeredConfigText,
  layeredHasUserLayer,
  layerReadError,
  sectionFallbackSink,
} from "./layered-config.ts";
import {
  hasUnterminatedString,
  isTableHeader,
  parseString,
  splitKeyValue,
  stripComment,
} from "./toml-primitives.ts";

/** One authored term. `termKey` is normalized; `displayTerm` is as written. */
export type ManualTerm = { termKey: string; displayTerm: string; definition: string };

/** A rejected config entry, reported to the user by `--refresh` (spec §8). */
export type ManualSkip = { entry: string; reason: string };

/**
 * `loaded: false` means the config could NOT be read — never "there are no
 * authored terms".
 *
 * This distinction is the whole reason the module does not use
 * `loadTomlSection`, which catches every error and returns defaults. Under the
 * desired-state semantics of `glossary-manual.ts`, an unreadable file
 * interpreted as an empty config would delete every authored term on the
 * machine. The removal half of the pre-pass therefore runs only on
 * `loaded: true`.
 */
export type GlossaryManualConfig =
  | { loaded: false }
  | {
      loaded: true;
      terms: ManualTerm[];
      /** Normalized alias -> the `termKey` it resolves to. */
      synonyms: Map<string, string>;
      skipped: ManualSkip[];
    };

const GLOSSARY_HEADER = "[glossary]";
const TERMS_HEADER = "[glossary.terms]";
const SYNONYMS_HEADER = "[glossary.synonyms]";

type RawEntry = { key: string; value: string };

/** Mutable cursor for the single line-by-line scan performed by `collectBlocks`. */
type BlockScan = {
  terms: RawEntry[];
  synonyms: RawEntry[];
  preSkipped: ManualSkip[];
  /** The block currently being filled, or `null` outside both blocks. */
  target: RawEntry[] | null;
  inGlossaryRoot: boolean;
};

/** Reported only inside one of the two blocks — elsewhere it is not this parser's business. */
function noteUnterminatedString(scan: BlockScan, line: string): void {
  if (scan.target === null) return;
  const trimmedLine = line.trim();
  const kv = splitKeyValue(trimmedLine);
  scan.preSkipped.push({
    entry: kv !== undefined ? parseString(kv.key) : trimmedLine,
    reason: "unterminated quoted value — definitions must be a single line",
  });
}

/** Retargets the scan on a `[table]` line. */
function enterTable(scan: BlockScan, header: string): void {
  scan.inGlossaryRoot = header === GLOSSARY_HEADER;
  if (header === TERMS_HEADER) scan.target = scan.terms;
  else if (header === SYNONYMS_HEADER) scan.target = scan.synonyms;
  else scan.target = null;
}

/** Reports a dotted key written under the parent `[glossary]` table. */
function noteDottedGlossaryKey(scan: BlockScan, trimmed: string): void {
  const kv = splitKeyValue(trimmed);
  const key = kv?.key.trim() ?? "";
  if (!key.startsWith("terms.") && !key.startsWith("synonyms.")) return;
  scan.preSkipped.push({
    entry: key,
    reason:
      "dotted keys under [glossary] are not read — move it under [glossary.terms] " +
      "or [glossary.synonyms]",
  });
}

function scanBlockLine(scan: BlockScan, line: string): void {
  if (hasUnterminatedString(line)) {
    noteUnterminatedString(scan, line);
    return;
  }
  const trimmed = stripComment(line).trim();
  if (trimmed === "") return;
  if (isTableHeader(trimmed)) {
    enterTable(scan, trimmed);
    return;
  }
  if (scan.inGlossaryRoot) {
    noteDottedGlossaryKey(scan, trimmed);
    return;
  }
  if (scan.target === null) return;
  const kv = splitKeyValue(trimmed);
  if (kv !== undefined) {
    scan.target.push({ key: parseString(kv.key), value: parseString(kv.valRaw) });
  }
}

/**
 * Collects the raw entries of both blocks in one pass.
 *
 * A dedicated loop rather than `forEachSectionEntry` because this parser must
 * report WHY an entry was rejected, and that helper deliberately discards the
 * distinction between "no `=` on the line" and "not in this section".
 *
 * `preSkipped` collects two kinds of rejection discovered during this scan,
 * before `buildTerms`/`buildSynonyms` ever see a raw entry:
 *
 * - a dotted key under the parent table (`[glossary]` + `terms.CDR = "…"`) —
 *   the one *valid TOML* shape this line parser cannot see. Full TOML
 *   compliance is out of scope — the parser is deliberately dependency-free —
 *   but silently ignoring a correctly-written term is the silent-failure
 *   class this whole slice exists to remove.
 * - an unterminated quoted value inside `[glossary.terms]` or
 *   `[glossary.synonyms]` — most commonly a `"""` block-string definition,
 *   which this single-line parser does not support (spec §3.3). Without this,
 *   the obvious authoring mistake of a multi-line definition drops silently:
 *   the opening line fails `hasUnterminatedString` and is skipped here, and
 *   the continuation lines have no `=` and are dropped by the `target push`
 *   below with no report at all. Reported only inside one of the two blocks
 *   — an unterminated string elsewhere is not this parser's business.
 */
function collectBlocks(raw: string): {
  terms: RawEntry[];
  synonyms: RawEntry[];
  preSkipped: ManualSkip[];
} {
  const scan: BlockScan = {
    terms: [],
    synonyms: [],
    preSkipped: [],
    target: null,
    inGlossaryRoot: false,
  };
  for (const line of raw.split(/\r?\n/)) scanBlockLine(scan, line);
  return { terms: scan.terms, synonyms: scan.synonyms, preSkipped: scan.preSkipped };
}

function buildTerms(raw: RawEntry[], skipped: ManualSkip[]): ManualTerm[] {
  const byKey = new Map<string, ManualTerm>();
  for (const { key, value } of raw) {
    const termKey = normalizeTerm(key);
    if (termKey === "") {
      skipped.push({ entry: key, reason: "key normalizes to nothing" });
      continue;
    }
    if (value.trim() === "") {
      skipped.push({ entry: key, reason: "empty definition" });
      continue;
    }
    if (byKey.has(termKey)) {
      // Two DIFFERENT raw keys normalizing to one term_key ("CDR" and "Cdr")
      // is last-wins like any duplicate, but unlike a literal duplicate it is
      // almost certainly a mistake, so it is reported.
      skipped.push({ entry: key, reason: `duplicate of an earlier entry for "${termKey}"` });
    }
    byKey.set(termKey, { termKey, displayTerm: key, definition: value.trim() });
  }
  return [...byKey.values()];
}

function buildSynonyms(
  raw: RawEntry[],
  terms: readonly ManualTerm[],
  skipped: ManualSkip[],
): Map<string, string> {
  const authored = new Set(terms.map((t) => t.termKey));
  const out = new Map<string, string>();
  for (const { key, value } of raw) {
    const alias = normalizeTerm(key);
    const target = normalizeTerm(value);
    if (alias === "" || target === "") {
      skipped.push({ entry: key, reason: "alias or target normalizes to nothing" });
      continue;
    }
    if (authored.has(alias)) {
      skipped.push({ entry: key, reason: "alias is itself an authored term" });
      continue;
    }
    if (!authored.has(target)) {
      // Aliases resolve only to AUTHORED terms in this slice. Pointing one at
      // a mined term would pull a mined row into the desired-state
      // reconciliation, which is a separate decision (spec §4).
      skipped.push({ entry: key, reason: `no authored term "${value}" to alias` });
      continue;
    }
    if (out.has(alias)) {
      // Last-wins, matching `buildTerms` and every other section of this
      // parser — but reported, because two aliases for the same phrase
      // pointing at different terms is a mistake, not an override.
      skipped.push({ entry: key, reason: `duplicate alias definition for "${key}"` });
    }
    out.set(alias, target);
  }
  return out;
}

export function parseGlossaryManualToml(raw: string): GlossaryManualConfig {
  const blocks = collectBlocks(raw);
  const skipped: ManualSkip[] = [...blocks.preSkipped];
  const terms = buildTerms(blocks.terms, skipped);
  const synonyms = buildSynonyms(blocks.synonyms, terms, skipped);
  return { loaded: true, terms, synonyms, skipped };
}

/**
 * Reads the layered config snapshot for `configDir` (base, active profile; glossary is not
 * pack-settable, so a pack layer never carries it).
 *
 * Deliberately NOT built on `loadTomlSection`: every failure must surface as
 * `loaded: false` rather than as an empty-but-valid config. See the
 * `GlossaryManualConfig` docstring. That includes an unreadable layer and a config with no user
 * layer file (a pack-only render), neither of which may read as "no terms".
 */
export function loadGlossaryManualFromConfigDir(configDir: string): GlossaryManualConfig {
  // A layer that exists but cannot be read is NOT "no terms": terms authored there would be
  // deleted by the desired-state pass. Record it and stay unloaded.
  const readError = layerReadError(configDir);
  if (readError !== undefined) {
    sectionFallbackSink(configDir, "glossary.terms")(readError);
    return { loaded: false };
  }
  // Glossary is not pack-settable, so it comes from user layers only. A pack-only config renders
  // non-null text, and reading it here would turn "no nimbus.toml" into "zero terms".
  if (!layeredHasUserLayer(configDir)) return { loaded: false };
  const text = layeredConfigText(configDir);
  if (text === null) return { loaded: false };
  try {
    return parseGlossaryManualToml(text);
  } catch (err) {
    sectionFallbackSink(configDir, "glossary.terms")(errorText(err));
    return { loaded: false };
  }
}
