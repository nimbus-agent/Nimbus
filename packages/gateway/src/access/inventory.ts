/**
 * What IAM grants in the account, from `GetAccountAuthorizationDetails`. It is whole or it is an
 * error: a role that was not read could be the one that uses a permission, or the one an `ignore`
 * line protects.
 */
import { findHoneytokensIn } from "../honeytoken/match.ts";
import { reportHoneytokenHit } from "../honeytoken/report.ts";
import { policyDocumentHash, policyStatements } from "../iam-policy/canonical.ts";
import { field, type Json } from "../supplychain/json-read.ts";
import { isRecord } from "../util/json-object.ts";
import { type AwsIam, AwsReadError, INVENTORY_MAX_BYTES } from "./aws-iam.ts";
import {
  ACCESS_SERVICE_ID,
  type Inventory,
  type Policy,
  type PolicyEntry,
  type Principal,
  type PrincipalKind,
} from "./types.ts";

const MAX_PAGES = 50;
const TEXT_MAX = 2048;

const unreadable = (what: string): AwsReadError =>
  new AwsReadError("failed", `the list of what IAM grants could not be read (${what})`);

function required(from: Json, key: string): string {
  const v = from[key];
  if (typeof v !== "string" || v === "" || v.length > TEXT_MAX) throw unreadable(key);
  return v;
}

/** A list AWS leaves out when it is empty. Anything else in it than objects is an error. */
function list(from: Json, key: string): readonly Json[] {
  const v = from[key] ?? [];
  if (!Array.isArray(v) || !v.every(isRecord)) throw unreadable(key);
  return v;
}

/** The AWS command prints a policy document as an object; the API itself gives it URL-encoded. */
function documentOf(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(decodeURIComponent(raw)) as unknown;
  } catch {
    return undefined;
  }
}

/** The action entries of the document's `Allow` statements that name actions; undefined when one is not text. */
export function policyEntries(document: unknown): readonly PolicyEntry[] | undefined {
  const out = new Map<string, PolicyEntry>();
  for (const [statement, s] of (policyStatements(document) ?? []).entries()) {
    if (s["Effect"] !== "Allow" || s["Action"] === undefined) continue;
    const actions: unknown[] = Array.isArray(s["Action"]) ? s["Action"] : [s["Action"]];
    for (const entry of actions) {
      if (typeof entry !== "string" || entry === "" || entry.length > TEXT_MAX) return undefined;
      const key = `${String(statement)} ${entry.toLowerCase()}`;
      if (out.has(key)) continue;
      out.set(key, {
        statement,
        entry,
        notResource: s["NotResource"] !== undefined,
        hasCondition: s["Condition"] !== undefined,
      });
    }
  }
  return [...out.values()];
}

/** A policy as it was read, with the planted decoys anywhere in its document: that is not kept. */
interface ReadPolicy extends Policy {
  readonly documentDecoys: readonly string[];
}
export interface ReadInventory extends Inventory {
  readonly policies: readonly ReadPolicy[];
}

function readDocument(
  raw: unknown,
): Pick<ReadPolicy, "documentHash" | "entries" | "documentDecoys"> {
  const document = documentOf(raw);
  const documentDecoys = findHoneytokensIn(document ?? raw);
  const documentHash = policyDocumentHash(document);
  const entries = policyEntries(document);
  if (documentHash === undefined || entries === undefined)
    return { documentHash: null, entries: [], documentDecoys };
  return { documentHash, entries, documentDecoys };
}

interface Holder extends Principal {
  readonly boundary: string | undefined;
  readonly attached: readonly string[];
  readonly inline: readonly ReadPolicy[];
}

const KINDS: readonly {
  readonly kind: PrincipalKind;
  readonly list: string;
  readonly prefix: string;
}[] = [
  { kind: "user", list: "UserDetailList", prefix: "User" },
  { kind: "role", list: "RoleDetailList", prefix: "Role" },
  { kind: "group", list: "GroupDetailList", prefix: "Group" },
];

function readHolder(raw: Json, kind: PrincipalKind, prefix: string): Holder {
  const arn = required(raw, "Arn");
  const awsId = required(raw, `${prefix}Id`);
  const inline = list(raw, `${prefix}PolicyList`).map((p): ReadPolicy => {
    const name = required(p, "PolicyName");
    return {
      key: `${arn}#${name}`,
      awsId,
      kind: "inline",
      name,
      defaultVersion: null,
      boundaryUses: 0,
      holdersUnclear: false,
      holders: [arn],
      ...readDocument(p["PolicyDocument"]),
    };
  });
  const boundary = field(raw, "PermissionsBoundary", "PermissionsBoundaryArn");
  return {
    arn,
    awsId,
    kind,
    name: required(raw, `${prefix}Name`),
    boundary: typeof boundary === "string" ? boundary : undefined,
    attached: list(raw, "AttachedManagedPolicies").map((a) => required(a, "PolicyArn")),
    inline,
  };
}

/** One principal can come in parts, on two pages. */
function joined(before: Holder | undefined, next: Holder): Holder {
  if (before === undefined) return next;
  return {
    ...next,
    boundary: next.boundary ?? before.boundary,
    attached: [...new Set([...before.attached, ...next.attached])],
    inline: [...new Map([...before.inline, ...next.inline].map((p) => [p.key, p])).values()],
  };
}

/** Values under each key, in order. */
function grouped(pairs: readonly (readonly [string, string])[]): ReadonlyMap<string, string[]> {
  const out = new Map<string, string[]>();
  for (const [key, value] of pairs) {
    const before = out.get(key);
    if (before === undefined) out.set(key, [value]);
    else before.push(value);
  }
  return out;
}

interface HoldersByPolicy {
  readonly attached: ReadonlyMap<string, readonly string[]>;
  readonly bounded: ReadonlyMap<string, readonly string[]>;
}

function readManaged(raw: Json, { attached, bounded }: HoldersByPolicy): ReadPolicy {
  const arn = required(raw, "Arn");
  const defaultVersion = required(raw, "DefaultVersionId");
  const version = list(raw, "PolicyVersionList").find((v) => v["VersionId"] === defaultVersion);
  const having = attached.get(arn) ?? [];
  const counted = raw["PermissionsBoundaryUsageCount"];
  return {
    key: arn,
    awsId: required(raw, "PolicyId"),
    kind: "managed",
    name: required(raw, "PolicyName"),
    defaultVersion,
    boundaryUses: Math.max(
      bounded.get(arn)?.length ?? 0,
      typeof counted === "number" ? counted : 0,
    ),
    holdersUnclear: raw["AttachmentCount"] !== having.length,
    holders: having,
    ...readDocument(version?.["Document"]),
  };
}

/** Everything IAM lists, page by page; nothing is returned until the last page arrived. */
export async function readInventory(aws: AwsIam): Promise<ReadInventory> {
  const untrackedRegions = await aws.untrackedRegions();
  const holders = new Map<string, Holder>();
  const policies = new Map<string, Json>();
  const from = async (marker: string | null, page: number, bytesBefore: number): Promise<void> => {
    const { body, next, bytes } = await aws.inventoryPage(marker);
    const total = bytesBefore + bytes;
    if (total > INVENTORY_MAX_BYTES || (next !== null && page >= MAX_PAGES)) {
      throw new AwsReadError("failed", "this account's IAM holds more than this release reads");
    }
    for (const { kind, list: key, prefix } of KINDS) {
      for (const raw of list(body, key)) {
        const holder = readHolder(raw, kind, prefix);
        holders.set(holder.arn, joined(holders.get(holder.arn), holder));
      }
    }
    for (const raw of list(body, "Policies")) policies.set(required(raw, "Arn"), raw);
    if (next !== null) await from(next, page + 1, total);
  };
  await from(null, 1, 0);
  const all = [...holders.values()];
  const byPolicy: HoldersByPolicy = {
    attached: grouped(all.flatMap((h) => h.attached.map((p) => [p, h.arn] as const))),
    bounded: grouped(all.flatMap((h) => (h.boundary === undefined ? [] : [[h.boundary, h.arn]]))),
  };
  return {
    untrackedRegions,
    principals: all.map(({ arn, awsId, kind, name }) => ({ arn, awsId, kind, name })),
    policies: [
      ...[...policies.values()].map((raw) => readManaged(raw, byPolicy)),
      ...all.flatMap((h) => h.inline),
    ],
  };
}

/**
 * The inventory without anything that holds a planted decoy (I69), and how many that were. Such a
 * principal or policy is left out whole: a text with the decoy taken out would be a false ARN. A
 * policy one of its holders is missing from can never be called unused.
 */
export function withoutDecoys(inventory: ReadInventory): { kept: Inventory; heldBack: number } {
  let heldBack = 0;
  const holdsNone = (value: unknown, found: readonly string[] = []): boolean => {
    const ids = [...new Set([...found, ...findHoneytokensIn(value)])];
    if (ids.length === 0) return true;
    reportHoneytokenHit(ids, "index", ACCESS_SERVICE_ID);
    heldBack += 1;
    return false;
  };
  const principals = inventory.principals.filter((p) => holdsNone(p));
  const known = new Set(principals.map((p) => p.arn));
  const gone = inventory.policies.filter(
    (p) => p.kind === "inline" && p.holders.some((h) => !known.has(h)),
  );
  // They go with their holder and are counted as one with it; a decoy inside is still told.
  const inside = findHoneytokensIn(gone.map((p) => [p.name, p.entries])).concat(
    gone.flatMap((p) => p.documentDecoys),
  );
  if (inside.length > 0) reportHoneytokenHit([...new Set(inside)], "index", ACCESS_SERVICE_ID);
  const policies = inventory.policies
    .filter((p) => p.kind === "managed" || p.holders.every((h) => known.has(h)))
    .map((p) => ({ policy: p, holders: p.holders.filter((h) => known.has(h)) }))
    .map(({ policy: { documentDecoys, ...policy }, holders }) => ({
      documentDecoys,
      policy: {
        ...policy,
        holders,
        holdersUnclear: policy.holdersUnclear || holders.length !== policy.holders.length,
      },
    }))
    .filter(({ policy, documentDecoys }) => holdsNone(policy, documentDecoys))
    .map(({ policy }) => policy);
  return { kept: { ...inventory, principals, policies }, heldBack };
}
