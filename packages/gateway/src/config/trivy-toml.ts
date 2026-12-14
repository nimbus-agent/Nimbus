import { isAbsolute } from "node:path";
import {
  layeredConfigText,
  type SectionFallbackSink,
  sectionFallbackSink,
} from "./layered-config.ts";
import {
  isTableHeader,
  parseBool,
  parseIntDec,
  parseString,
  splitKeyValue,
  stripComment,
} from "./toml-primitives.ts";

/**
 * `[trivy]` - the sandboxed Trivy scanner connector (Phase 12 slice 3, ruling T1). It runs a user
 * binary on a schedule, so it is OPT-IN: nothing registers unless `enabled = true`. `binary` is an
 * absolute path (else `trivy` on `PATH`); `offline = true` never downloads the vulnerability
 * database; `timeout_seconds` bounds one scan (30-3600, default 600). A bad value falls back to that
 * key's default, reported through `sectionFallbackSink` so `nimbus config explain` names it.
 */
export type NimbusTrivyToml = {
  readonly enabled: boolean;
  /** An absolute path, or `undefined` (look `trivy` up on `PATH`). */
  readonly binary: string | undefined;
  readonly offline: boolean;
  readonly timeoutSeconds: number;
};

export const TRIVY_TIMEOUT_MIN_SECONDS = 30;
export const TRIVY_TIMEOUT_MAX_SECONDS = 3600;
const TRIVY_TIMEOUT_DEFAULT_SECONDS = 600;

export function defaultTrivyConfig(): NimbusTrivyToml {
  return Object.freeze({
    enabled: false,
    binary: undefined,
    offline: false,
    timeoutSeconds: TRIVY_TIMEOUT_DEFAULT_SECONDS,
  });
}

type Draft = { -readonly [K in keyof NimbusTrivyToml]: NimbusTrivyToml[K] };

/**
 * `binary`'s path: a TOML literal string (`'/opt/trivy'`, no escapes, so no `'` inside) or a basic
 * string through `parseString`. A stray quote left at either end is malformed: `undefined`.
 */
function parseBinaryPath(raw: string): string | undefined {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    const inner = t.slice(1, -1);
    return inner.includes("'") ? undefined : inner;
  }
  const p = parseString(t);
  return /^['"]|['"]$/.test(p) ? undefined : p;
}

function applyKey(
  draft: Draft,
  key: string,
  valRaw: string,
  onFallback: SectionFallbackSink | undefined,
): void {
  const bad = (what: string, dflt: string): void =>
    onFallback?.(`[trivy].${key} must be ${what} (got: ${valRaw}); using ${dflt}`);
  if (key === "enabled" || key === "offline") {
    const b = parseBool(valRaw);
    if (b === undefined) bad("true or false", "false");
    else draft[key] = b;
  } else if (key === "binary") {
    const p = parseBinaryPath(valRaw);
    if (p !== undefined && p !== "" && isAbsolute(p)) draft.binary = p;
    else bad("an absolute path", "trivy on PATH");
  } else if (key === "timeout_seconds") {
    const n = parseIntDec(valRaw);
    if (n !== undefined && n >= TRIVY_TIMEOUT_MIN_SECONDS && n <= TRIVY_TIMEOUT_MAX_SECONDS) {
      draft.timeoutSeconds = n;
    } else {
      bad(
        `a whole number from ${String(TRIVY_TIMEOUT_MIN_SECONDS)} to ${String(TRIVY_TIMEOUT_MAX_SECONDS)}`,
        String(TRIVY_TIMEOUT_DEFAULT_SECONDS),
      );
    }
  }
}

export function parseNimbusTomlTrivy(
  source: string,
  onFallback?: SectionFallbackSink,
): NimbusTrivyToml {
  const draft: Draft = { ...defaultTrivyConfig() };
  let inSection = false;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = stripComment(line).trim();
    if (isTableHeader(trimmed)) {
      inSection = trimmed === "[trivy]";
      continue;
    }
    if (!inSection || trimmed === "") continue;
    const kv = splitKeyValue(trimmed);
    if (kv !== undefined) applyKey(draft, kv.key, kv.valRaw, onFallback);
  }
  return Object.freeze(draft);
}

/** `[trivy]` over the layered snapshot (packs, base, active profile). */
export function loadNimbusTrivyFromConfigDir(configDir: string): NimbusTrivyToml {
  const raw = layeredConfigText(configDir);
  if (raw === null) return defaultTrivyConfig();
  return parseNimbusTomlTrivy(raw, sectionFallbackSink(configDir, "trivy"));
}
