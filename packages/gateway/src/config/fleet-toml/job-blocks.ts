/** Reading each `[[fleet.job]]` block into a validated job, sweep settings included. */

import {
  isTableHeader,
  parseBool,
  parseIntDec,
  parseString,
  splitKeyValue,
  stripComment,
} from "../toml-primitives.ts";
import { camel } from "./fleet-section.ts";
import {
  FleetConfigError,
  type FleetJobParamValue,
  type FleetJobSweepToml,
  type NimbusFleetJobToml,
  SWEEP_KINDS,
  type SweepKind,
} from "./schema.ts";

/** A sweep's per-run cap ceiling — refused above, never clamped (the `media allow-remote --limit` posture). */
export const MAX_SWEEP_SUBJECTS = 500;

function isSweepKind(s: string): s is SweepKind {
  return (SWEEP_KINDS as readonly string[]).includes(s);
}

/**
 * `symbols` was a sweep kind until 2026-12-29. Only `ghost` and `conflicts` took it, so an owner who still has it in
 * a job is told why it went, not that it never existed.
 */
function sweepKindProblem(kind: string): string {
  return kind === "symbols"
    ? 'cannot sweep "symbols" any more: only ghost and conflicts did, they report on teammates only, and a sweep ' +
        'asks none, so every brief was empty. Give the job one file instead: file = "src/auth.ts"'
    : `has unknown sweep "${kind}" (expected one of ${SWEEP_KINDS.join(", ")})`;
}

const JOB_RESERVED = new Set([
  "name",
  "agent",
  "interval_seconds",
  "enabled",
  "digest_min_delta",
  "sweep",
  "max_subjects",
  "path_prefix",
]);

/** One `[[fleet.job]]` block as read, before `validateJobDraft` turns it into a job. */
export type FleetJobDraft = {
  name?: string;
  agent?: string;
  intervalSeconds?: number;
  /** Set when `interval_seconds` is present at all, readable or not. */
  intervalRaw?: string;
  enabledRaw?: string;
  params: Record<string, FleetJobParamValue>;
  digestMinDelta?: number;
  sweep?: string;
  maxSubjectsRaw?: string;
  pathPrefix?: string;
};

/** One key/value line of a `[[fleet.job]]` block, from the text scanner or an `EffectiveSection`. */
type FleetJobEntry = { readonly key: string; readonly valRaw: string };

/**
 * Apply one `[[fleet.job]]` key to the block being read. Nothing throws here: validation runs over
 * the whole block in `validateJobDraft`, so every refusal can name the job whatever the key order.
 */
function applyJobKey(cur: FleetJobDraft, key: string, valRaw: string): void {
  if (key === "name") {
    cur.name = parseString(valRaw);
    return;
  }
  if (key === "agent") {
    cur.agent = parseString(valRaw);
    return;
  }
  if (key === "interval_seconds") {
    cur.intervalRaw = valRaw;
    const n = parseIntDec(valRaw);
    if (n !== undefined) cur.intervalSeconds = n;
    return;
  }
  if (key === "enabled") {
    cur.enabledRaw = valRaw;
    return;
  }
  if (key === "digest_min_delta") {
    const n = parseIntDec(valRaw);
    if (n !== undefined) cur.digestMinDelta = n;
    return;
  }
  if (key === "sweep") {
    cur.sweep = parseString(valRaw);
    return;
  }
  if (key === "max_subjects") {
    // Kept RAW: validity depends on whether `sweep` is set, which a later line may decide.
    cur.maxSubjectsRaw = valRaw;
    return;
  }
  if (key === "path_prefix") {
    cur.pathPrefix = parseString(valRaw);
    return;
  }
  if (!JOB_RESERVED.has(key)) {
    const n = parseIntDec(valRaw);
    cur.params[camel(key)] = n ?? parseString(valRaw);
  }
}

export function readJobDraft(entries: readonly FleetJobEntry[]): FleetJobDraft {
  const draft: FleetJobDraft = { params: {} };
  for (const e of entries) applyJobKey(draft, e.key, e.valRaw);
  return draft;
}

/** A block with nothing in it is not a job (today's rule: no name, agent or interval). */
export function isEmptyDraft(d: FleetJobDraft): boolean {
  return d.name === undefined && d.agent === undefined && d.intervalSeconds === undefined;
}

/**
 * Rules 3–5 of the sweep spec (§ 4) — the syntactic half. Rules 1 and 2 need the agent map and run
 * in `fleet/fleet-sweep-support.ts`, since `config/` does not import `fleet/`.
 */
function resolveSweep(name: string, d: FleetJobDraft): FleetJobSweepToml | null {
  if (d.sweep === undefined) {
    if (d.maxSubjectsRaw !== undefined || d.pathPrefix !== undefined) {
      throw new FleetConfigError(
        `[[fleet.job]] ${name} sets max_subjects or path_prefix without sweep`,
      );
    }
    return null;
  }
  const kind = d.sweep;
  if (!isSweepKind(kind)) {
    throw new FleetConfigError(`[[fleet.job]] ${name} ${sweepKindProblem(kind)}`);
  }
  const n = d.maxSubjectsRaw === undefined ? undefined : parseIntDec(d.maxSubjectsRaw);
  if (n === undefined || n < 1 || n > MAX_SWEEP_SUBJECTS) {
    throw new FleetConfigError(
      `[[fleet.job]] ${name} requires max_subjects between 1 and ${String(MAX_SWEEP_SUBJECTS)} ` +
        `when sweep is set (refused, not clamped; an unbounded sweep must not be expressible)`,
    );
  }
  if (d.pathPrefix === "") {
    // Every path starts with "", so an empty prefix would silently mean "no narrowing". Refused, not
    // trimmed or dropped: a path may legally contain spaces, so whitespace is kept verbatim.
    throw new FleetConfigError(`[[fleet.job]] ${name} path_prefix must not be empty`);
  }
  if (d.pathPrefix !== undefined && kind !== "paths") {
    throw new FleetConfigError(`[[fleet.job]] ${name} path_prefix applies only to sweep = "paths"`);
  }
  return { kind, maxSubjects: n, pathPrefix: d.pathPrefix ?? null };
}

/** A parsed block: a full job (enabled or not), or a disabling stub that names a job only. */
export type FleetJobBlock =
  | { readonly job: NimbusFleetJobToml; readonly enabled: boolean }
  | { readonly stub: { readonly name: string; readonly agent: string | null } };

/**
 * Validate a non-empty draft. An INCOMPLETE enabled block is a job the owner meant to configure, so
 * it is refused rather than defaulted (a schedule they did not choose). `enabled = false` relaxes
 * only `agent` and `interval_seconds`: every other field that is present is still checked.
 */
export function validateJobDraft(draft: FleetJobDraft): FleetJobBlock {
  const { name, agent, intervalSeconds, params, digestMinDelta } = draft;
  if (name === undefined) throw new FleetConfigError("[[fleet.job]] requires name");
  let enabled = true;
  if (draft.enabledRaw !== undefined) {
    const b = parseBool(draft.enabledRaw);
    if (b === undefined) {
      throw new FleetConfigError(`[[fleet.job]] ${name} enabled must be true or false`);
    }
    enabled = b;
  }
  // A zero admits every metric whose absolute delta is >= 0 — that is, every metric, including ones
  // that did not move — so it turns the threshold inside out and reports MORE than no threshold at
  // all. A malformed value still falls through to the default, as it always has.
  if (digestMinDelta !== undefined && digestMinDelta < 1) {
    throw new FleetConfigError(
      `[[fleet.job]] ${name} digest_min_delta must be >= 1 ` +
        `(got ${String(digestMinDelta)}); a zero would report every metric, including unchanged ones`,
    );
  }
  if (agent === undefined && enabled) {
    throw new FleetConfigError(`[[fleet.job]] ${name} requires agent`);
  }
  const intervalBad =
    draft.intervalRaw !== undefined && (intervalSeconds === undefined || intervalSeconds <= 0);
  if (intervalBad || (intervalSeconds === undefined && enabled)) {
    throw new FleetConfigError(`[[fleet.job]] ${name} requires interval_seconds > 0`);
  }
  const sweep = resolveSweep(name, draft);
  if (agent === undefined || intervalSeconds === undefined) {
    return { stub: { name, agent: agent ?? null } };
  }
  return {
    job: { name, agent, intervalSeconds, params, digestMinDelta: digestMinDelta ?? 1, sweep },
    enabled,
  };
}

/** One block's entries to a parsed block; `undefined` for an empty block. Throws `FleetConfigError`. */
function parseFleetJobBlock(entries: readonly FleetJobEntry[]): FleetJobBlock | undefined {
  const draft = readJobDraft(entries);
  return isEmptyDraft(draft) ? undefined : validateJobDraft(draft);
}

/**
 * The STRICT reader, for the pack check: throws on the first block error, a duplicate name or a
 * stub. Returns enabled jobs and full disabled ones alike; nothing schedules from this list.
 */
export function parseNimbusTomlFleetJobs(source: string): NimbusFleetJobToml[] {
  const jobs: NimbusFleetJobToml[] = [];
  const seen = new Set<string>();
  for (const entries of fleetJobBlocks(source)) {
    const parsed = parseFleetJobBlock(entries);
    if (parsed === undefined) continue;
    if ("stub" in parsed) {
      const missing = parsed.stub.agent === null ? "agent" : "interval_seconds > 0";
      throw new FleetConfigError(`[[fleet.job]] ${parsed.stub.name} requires ${missing}`);
    }
    if (seen.has(parsed.job.name)) {
      throw new FleetConfigError(`[[fleet.job]] duplicate name: ${parsed.job.name}`);
    }
    seen.add(parsed.job.name);
    jobs.push(parsed.job);
  }
  return jobs;
}

/** Each `[[fleet.job]]` block's key/value entries, in file order (empty blocks included). */
function fleetJobBlocks(source: string): FleetJobEntry[][] {
  const blocks: FleetJobEntry[][] = [];
  let cur: FleetJobEntry[] | undefined;
  for (const line of source.split(/\r?\n/)) {
    const trimmed = stripComment(line).trim();
    if (trimmed === "") continue;
    if (isTableHeader(trimmed)) {
      cur = undefined;
      if (trimmed === "[[fleet.job]]") {
        cur = [];
        blocks.push(cur);
      }
      continue;
    }
    if (cur === undefined) continue;
    const kv = splitKeyValue(trimmed);
    if (kv !== undefined) cur.push(kv);
  }
  return blocks;
}
