/** The reviewed record of gaps (`connector-host-gaps.json`): its shape and its strict reader. */

const LITERAL_GAP_KINDS = ["not called", "declared at spawn"] as const;
const UNREACHABLE_KINDS = [
  "redirect only",
  "code-called, cannot declare",
  "no network today",
] as const;

export type LiteralGapKind = (typeof LITERAL_GAP_KINDS)[number];
export type UnreachableKind = (typeof UNREACHABLE_KINDS)[number];

/** A host named in a connector's source that is deliberately not in its fixed network list. */
export interface LiteralGap {
  readonly connector: string;
  readonly host: string;
  readonly kind: LiteralGapKind;
  readonly reason: string;
  /** For `declared at spawn`: the repo-relative file that adds the host. Checked to contain it. */
  readonly file?: string;
}

/** Hosts a connector reaches that no list can name. A known failure, recorded and not excused. */
export interface KnownUnreachable {
  readonly connector: string;
  readonly hosts: string;
  readonly kind: UnreachableKind;
  readonly reason: string;
}

/** What the scan flags in a connector that it cannot read itself. Sorted, no duplicates. */
export interface ConnectorSignals {
  /** Env var names that hold a URL or a host. */
  readonly env: readonly string[];
  /** CLI commands, by their first words. */
  readonly cli: readonly string[];
  /** URL literals whose host is built at run time, with each substitution written `${}`. */
  readonly dynamicUrls: readonly string[];
}

export interface HandRead {
  readonly reaches: string;
  readonly decision: string;
  /** The signals this reading covered. A difference from the scan fails. */
  readonly covers: ConnectorSignals;
}

export interface ConnectorHostGaps {
  /** Manifest keys with no connector directory, and why. */
  readonly manifestsWithoutConnector: Readonly<Record<string, string>>;
  /** Connector directories with no manifest key, why, and what they declare instead. */
  readonly connectorsWithoutManifest: Readonly<
    Record<string, { readonly reason: string; readonly network: readonly string[] }>
  >;
  readonly literalGaps: readonly LiteralGap[];
  readonly knownUnreachable: readonly KnownUnreachable[];
  readonly handRead: Readonly<Record<string, HandRead>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireText(value: unknown, where: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`connector-host-gaps: ${where} must be non-empty text`);
  }
  return value;
}

function requireObject(root: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = root[key];
  if (!isRecord(value)) throw new Error(`connector-host-gaps: ${key} must be an object`);
  return value;
}

function requireArray(root: Record<string, unknown>, key: string): readonly unknown[] {
  const value = root[key];
  if (!Array.isArray(value)) throw new Error(`connector-host-gaps: ${key} must be an array`);
  return value;
}

function requireKind<K extends string>(value: unknown, allowed: readonly K[], where: string): K {
  const found = allowed.find((k) => k === value);
  if (found === undefined) {
    throw new Error(`connector-host-gaps: ${where} kind must be one of ${allowed.join(", ")}`);
  }
  return found;
}

function parseLiteralGap(value: unknown, i: number): LiteralGap {
  const where = `literalGaps[${String(i)}]`;
  if (!isRecord(value)) throw new Error(`connector-host-gaps: ${where} must be an object`);
  const kind = requireKind(value["kind"], LITERAL_GAP_KINDS, where);
  const base = {
    connector: requireText(value["connector"], `${where}.connector`),
    host: requireText(value["host"], `${where}.host`),
    kind,
    reason: requireText(value["reason"], `${where}.reason`),
  };
  return kind === "declared at spawn"
    ? { ...base, file: requireText(value["file"], `${where}.file`) }
    : base;
}

function parseUnreachable(value: unknown, i: number): KnownUnreachable {
  const where = `knownUnreachable[${String(i)}]`;
  if (!isRecord(value)) throw new Error(`connector-host-gaps: ${where} must be an object`);
  return {
    connector: requireText(value["connector"], `${where}.connector`),
    hosts: requireText(value["hosts"], `${where}.hosts`),
    kind: requireKind(value["kind"], UNREACHABLE_KINDS, where),
    reason: requireText(value["reason"], `${where}.reason`),
  };
}

function parseNoManifest(
  value: unknown,
  id: string,
): { readonly reason: string; readonly network: readonly string[] } {
  const where = `connectorsWithoutManifest.${id}`;
  if (!isRecord(value)) throw new Error(`connector-host-gaps: ${where} must be an object`);
  const network = value["network"];
  if (!Array.isArray(network)) {
    throw new Error(`connector-host-gaps: ${where}.network must be an array`);
  }
  return {
    reason: requireText(value["reason"], `${where}.reason`),
    network: network.map((h, i) => requireText(h, `${where}.network[${String(i)}]`)),
  };
}

function parseCovers(value: unknown, where: string): ConnectorSignals {
  if (!isRecord(value)) throw new Error(`connector-host-gaps: ${where}.covers must be an object`);
  return {
    env: parseStringList(value["env"], `${where}.covers.env`),
    cli: parseStringList(value["cli"], `${where}.covers.cli`),
    dynamicUrls: parseStringList(value["dynamicUrls"], `${where}.covers.dynamicUrls`),
  };
}

function parseStringList(value: unknown, where: string): string[] {
  if (!Array.isArray(value)) throw new Error(`connector-host-gaps: ${where} must be an array`);
  return value.map((item, i) => requireText(item, `${where}[${String(i)}]`));
}

function parseHandRead(value: unknown, id: string): HandRead {
  const where = `handRead.${id}`;
  if (!isRecord(value)) throw new Error(`connector-host-gaps: ${where} must be an object`);
  return {
    reaches: requireText(value["reaches"], `${where}.reaches`),
    decision: requireText(value["decision"], `${where}.decision`),
    covers: parseCovers(value["covers"], where),
  };
}

export function parseGapsFile(text: string): ConnectorHostGaps {
  const root: unknown = JSON.parse(text);
  if (!isRecord(root)) throw new Error("connector-host-gaps: the root must be an object");
  return {
    manifestsWithoutConnector: Object.fromEntries(
      Object.entries(requireObject(root, "manifestsWithoutConnector")).map(([k, v]) => [
        k,
        requireText(v, `manifestsWithoutConnector.${k}`),
      ]),
    ),
    connectorsWithoutManifest: Object.fromEntries(
      Object.entries(requireObject(root, "connectorsWithoutManifest")).map(([k, v]) => [
        k,
        parseNoManifest(v, k),
      ]),
    ),
    literalGaps: requireArray(root, "literalGaps").map(parseLiteralGap),
    knownUnreachable: requireArray(root, "knownUnreachable").map(parseUnreachable),
    handRead: Object.fromEntries(
      Object.entries(requireObject(root, "handRead")).map(([k, v]) => [k, parseHandRead(v, k)]),
    ),
  };
}
