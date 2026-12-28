/** Holds every connector's scan against its manifest entry and the reviewed gaps. */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { type ConnectorScan, scanConnector } from "./connector-scan.ts";
import { lowerSet, undeclaredIn } from "./declared-hosts.ts";
import type { ConnectorHostGaps, ConnectorSignals, LiteralGap } from "./gaps-file.ts";

export interface AuditInput {
  readonly packageRoot: string;
  readonly repoRoot: string;
  readonly manifests: Readonly<Record<string, readonly string[]>>;
  readonly gaps: ConnectorHostGaps;
}

export interface AuditResult {
  readonly problems: readonly string[];
  readonly connectorsScanned: number;
  readonly filesScanned: number;
}

/** `google_drive` is `google-drive`, and `montecarlo` is `monte-carlo`. */
function normalizeId(id: string): string {
  return id.replace(/[-_]/g, "").toLowerCase();
}

function checkLiteralGap(
  gap: LiteralGap,
  scans: ReadonlyMap<string, ConnectorScan>,
  declaredFor: (dir: string) => ReadonlySet<string>,
  repoRoot: string,
): string[] {
  const label = `${gap.connector}: ${gap.host}`;
  const scan = scans.get(gap.connector);
  if (scan === undefined) return [`gaps file names ${gap.connector}, which does not exist`];
  const key = gap.host.toLowerCase();
  if (!scan.hosts.has(key) && !scan.bareHosts.has(key)) {
    return [`${label}: stale gap, the source no longer names this host`];
  }
  const stillMissing = scan.hosts.has(key)
    ? undeclaredIn([key], [], declaredFor(gap.connector))
    : undeclaredIn([], [key], declaredFor(gap.connector));
  if (stillMissing.length === 0) return [`${label}: stale gap, this host is declared`];
  if (gap.kind !== "declared at spawn") return [];
  const path = join(repoRoot, gap.file ?? "");
  const named =
    existsSync(path) && readFileSync(path, "utf8").includes(gap.host.split(":")[0] ?? gap.host);
  return named ? [] : [`${label}: recorded as declared at spawn, but ${gap.file} does not name it`];
}

function checkManifestRecords(
  input: AuditInput,
  dirs: readonly string[],
  dirOfKey: ReadonlyMap<string, string>,
): string[] {
  const { manifests, gaps } = input;
  const problems: string[] = [];
  const keysWithDir = new Set(dirOfKey.values());
  for (const key of Object.keys(manifests)) {
    const recorded = gaps.manifestsWithoutConnector[key] !== undefined;
    if (!dirOfKey.has(key) && !recorded) {
      problems.push(`manifest ${key} has no connector directory, and no record says why`);
    }
    if (dirOfKey.has(key) && recorded) {
      problems.push(`manifest ${key}: stale record, its connector directory exists`);
    }
  }
  for (const key of Object.keys(gaps.manifestsWithoutConnector)) {
    if (manifests[key] === undefined) {
      problems.push(`manifest ${key}: stale record, no such manifest`);
    }
  }
  for (const dir of dirs) {
    const recorded = gaps.connectorsWithoutManifest[dir] !== undefined;
    if (!keysWithDir.has(dir) && !recorded) {
      problems.push(`connector ${dir} has no manifest, and no record says why`);
    }
    if (keysWithDir.has(dir) && recorded) {
      problems.push(`connector ${dir}: stale record, it has a manifest`);
    }
  }
  return problems;
}

function signalsWithNoRecord(dir: string, signals: ConnectorSignals): string[] {
  const problems: string[] = [];
  if (signals.cli.length > 0) {
    problems.push(`${dir}: shells out (${signals.cli.join(", ")}), so it needs a handRead record`);
  }
  if (signals.dynamicUrls.length > 0) {
    problems.push(
      `${dir}: builds a URL at run time (${signals.dynamicUrls.join(", ")}), so it needs a handRead record`,
    );
  }
  if (signals.env.length > 0) {
    problems.push(
      `${dir}: reads a host from ${signals.env.join(", ")}, so it needs a handRead record`,
    );
  }
  return problems;
}

/** A hand read covers what was read, and nothing that arrives later. */
function signalsAgainstRecord(
  dir: string,
  signals: ConnectorSignals,
  covers: ConnectorSignals,
): string[] {
  const problems: string[] = [];
  const categories = [
    ["env var", signals.env, covers.env],
    ["CLI command", signals.cli, covers.cli],
    ["dynamic URL", signals.dynamicUrls, covers.dynamicUrls],
  ] as const;
  for (const [label, now, recorded] of categories) {
    for (const item of now) {
      if (!recorded.includes(item)) {
        problems.push(
          `${dir}: ${label} ${item} is new since the hand read. Read it again, check its hosts, and update handRead.${dir}.covers`,
        );
      }
    }
    for (const item of recorded) {
      if (!now.includes(item)) {
        problems.push(
          `${dir}: stale handRead, ${label} ${item} is no longer in the code. Read it again and update handRead.${dir}.covers`,
        );
      }
    }
  }
  return problems;
}

function checkConnector(
  dir: string,
  scan: ConnectorScan,
  declared: ReadonlySet<string>,
  excused: ReadonlySet<string>,
  gaps: ConnectorHostGaps,
): string[] {
  const problems: string[] = [];
  for (const host of undeclaredIn(scan.hosts, scan.bareHosts, declared)) {
    if (!excused.has(`${dir}\0${host}`)) {
      problems.push(`${dir}: ${host} is named in its code, and neither declared nor recorded`);
    }
  }
  const record = gaps.handRead[dir];
  return [
    ...problems,
    ...(record === undefined
      ? signalsWithNoRecord(dir, scan.signals)
      : signalsAgainstRecord(dir, scan.signals, record.covers)),
  ];
}

export function auditConnectorHosts(input: AuditInput): AuditResult {
  const { packageRoot, repoRoot, manifests, gaps } = input;
  const connectorsRoot = join(packageRoot, "connectors");
  const dirs = existsSync(connectorsRoot)
    ? readdirSync(connectorsRoot)
        .filter((d) => statSync(join(connectorsRoot, d)).isDirectory())
        .sort((a, b) => a.localeCompare(b))
    : [];
  if (dirs.length === 0) {
    return {
      problems: [`no connectors found under ${connectorsRoot}: nothing was audited`],
      connectorsScanned: 0,
      filesScanned: 0,
    };
  }

  const dirByNormalized = new Map(dirs.map((d) => [normalizeId(d), d]));
  const dirOfKey = new Map<string, string>();
  for (const key of Object.keys(manifests)) {
    const dir = dirByNormalized.get(normalizeId(key));
    if (dir !== undefined) dirOfKey.set(key, dir);
  }
  const declaredByDir = new Map<string, Set<string>>();
  for (const [key, dir] of dirOfKey) declaredByDir.set(dir, lowerSet(manifests[key] ?? []));
  for (const [dir, record] of Object.entries(gaps.connectorsWithoutManifest)) {
    if (!declaredByDir.has(dir)) declaredByDir.set(dir, lowerSet(record.network));
  }
  const declaredFor = (dir: string): ReadonlySet<string> => declaredByDir.get(dir) ?? new Set();

  const scans = new Map<string, ConnectorScan>();
  const allFiles = new Set<string>();
  for (const dir of dirs) {
    const scan = scanConnector(join(connectorsRoot, dir, "src"), resolve(packageRoot));
    scans.set(dir, scan);
    for (const f of scan.files) allFiles.add(f);
  }

  const problems = checkManifestRecords(input, dirs, dirOfKey);
  const excused = new Set(gaps.literalGaps.map((g) => `${g.connector}\0${g.host.toLowerCase()}`));
  for (const dir of dirs) {
    const scan = scans.get(dir);
    if (scan !== undefined) {
      problems.push(...checkConnector(dir, scan, declaredFor(dir), excused, gaps));
    }
  }
  for (const gap of gaps.literalGaps) {
    problems.push(...checkLiteralGap(gap, scans, declaredFor, repoRoot));
  }
  for (const id of Object.keys(gaps.handRead)) {
    if (!scans.has(id)) problems.push(`handRead names ${id}, which does not exist`);
  }
  for (const record of gaps.knownUnreachable) {
    if (!scans.has(record.connector)) {
      problems.push(`knownUnreachable names ${record.connector}, which does not exist`);
    }
  }
  return { problems, connectorsScanned: dirs.length, filesScanned: allFiles.size };
}
