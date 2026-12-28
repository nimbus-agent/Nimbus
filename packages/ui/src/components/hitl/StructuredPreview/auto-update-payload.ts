/** An extension update or rollback payload, read field by field into what the preview draws. */

import { asRecord, readStringArray, readStringField } from "../payload-read";
import { type PublisherBadge, readNotes, readPublisherBadge } from "./publisher";

export type Permissions = { network: string[]; filesystem: { read: string[]; write: string[] } };

function readPermissions(v: unknown): Permissions {
  const rec = asRecord(v);
  const fs = asRecord(rec["filesystem"]);
  return {
    network: readStringArray(rec["network"]),
    filesystem: { read: readStringArray(fs["read"]), write: readStringArray(fs["write"]) },
  };
}

export type SignatureStatus = "verified" | "signature_failed" | "publisher_key_conflict";

/**
 * A package the update installs alongside the new version, as the gateway's plan lists it, or an
 * entry that could not be read: it is still shown (and counted), so the list never understates.
 */
export type AddedPackageView =
  | {
      unreadable: false;
      /** `id@version`: stable across renders, used as the list key. */
      key: string;
      id: string;
      version: string;
      registry: string | null;
      /** null: the package is unsigned (the CLI's `unsigned`). */
      publisher: { id: string; fingerprint: string } | null;
      /** Set only for a VERIFIED publisher: the gateway's one sentence. */
      publisherBadge?: string;
      /** A publisher key change, as the gateway states it. */
      publisherChangeNote?: string;
      starterPack: boolean;
      permissions: Permissions;
    }
  | { unreadable: true; key: string };

/** A connector requirement the owner must act on (anything but `met`). */
interface NeedView {
  connector: string;
  text: string;
}

export interface AutoUpdatePayload {
  /** What the update adds (absent: nothing, or an older gateway). */
  addedPackages: AddedPackageView[];
  addedUnion?: Permissions;
  needs: NeedView[];
  displayName?: string;
  fromVersion?: string;
  toVersion?: string;
  channel?: string;
  changelog?: string;
  /** Derived from `verificationStatus` (or, from an older gateway, `publisherStatus`). */
  signature?: SignatureStatus;
  badge?: PublisherBadge;
  notes: string[];
  /** What the sandbox on this machine does with the new version's network hosts. */
  networkReach?: string;
  /** What the new version's file grants do here, as the run approval will judge them. */
  fileAccess?: string;
  /** How the new version's registry-signed score compares with the installed one's (gateway text). */
  qualityChange?: string;
  addedPermissions?: {
    network?: string[];
    filesystem?: { read?: string[]; write?: string[] };
  };
  removedPermissions?: {
    network?: string[];
    filesystem?: { read?: string[]; write?: string[] };
  };
}

const SIGNATURE_STATUSES: ReadonlySet<string> = new Set([
  "verified",
  "signature_failed",
  "publisher_key_conflict",
]);

/**
 * The update's signature status. `publisherStatus` meant "the signature verified" (never "Nimbus
 * verified the publisher"), so an older gateway's `verified` still reads as a verified signature.
 */
function readSignature(details: Record<string, unknown>): SignatureStatus | undefined {
  const v = details["verificationStatus"];
  if (typeof v === "string") {
    return SIGNATURE_STATUSES.has(v) ? (v as SignatureStatus) : undefined;
  }
  return details["publisherStatus"] === "verified" ? "verified" : undefined;
}

/** The package's publisher: id and fingerprint, or null (unsigned, or not readable as both). */
function readAddedPublisher(v: unknown): { id: string; fingerprint: string } | null {
  const rec = asRecord(v);
  const id = readStringField(rec, "id");
  const fingerprint = readStringField(rec, "fingerprint");
  return id === undefined || fingerprint === undefined ? null : { id, fingerprint };
}

/** One view per entry of the gateway's `addedPackages`; one missing an id or version is unreadable. */
function readAddedPackages(v: unknown): AddedPackageView[] {
  if (!Array.isArray(v)) return [];
  let unreadable = 0;
  return v.map((entry): AddedPackageView => {
    const rec = asRecord(entry);
    const id = readStringField(rec, "id");
    const version = readStringField(rec, "version");
    if (id === undefined || version === undefined) {
      unreadable += 1;
      return { unreadable: true, key: `unreadable-${unreadable}` };
    }
    const badge = readStringField(rec, "publisherBadge");
    const note = readStringField(rec, "publisherChangeNote");
    return {
      unreadable: false,
      key: `${id}@${version}`,
      id,
      version,
      registry: readStringField(rec, "registry") ?? null,
      publisher: readAddedPublisher(rec["publisher"]),
      ...(badge === undefined ? {} : { publisherBadge: badge }),
      ...(note === undefined || note === "" ? {} : { publisherChangeNote: note }),
      starterPack: rec["kind"] === "starter-pack",
      permissions: readPermissions(rec["permissions"]),
    };
  });
}

/** The status after a connector's name, as the CLI's `Needs:` block words it. */
function needText(state: string, fix: readonly string[]): string {
  const run = fix.join(" && ");
  switch (state) {
    case "configured_never_synced":
      return `connected, never synced — run: ${run}`;
    case "not_connected":
      return `not connected — run: ${run}`;
    case "unknown_connector":
      return "not a connector this Nimbus knows";
    case "unknown":
      return "status unavailable";
    default:
      return state;
  }
}

/** The connector requirements the owner must act on: every one whose state is not `met`. */
function readNeeds(v: unknown): NeedView[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((entry) => {
    const rec = asRecord(entry);
    const connector = readStringField(rec, "connector");
    const state = readStringField(rec, "state");
    if (connector === undefined || state === undefined || state === "met") return [];
    return [{ connector, text: needText(state, readStringArray(rec["fix"])) }];
  });
}

export function readAutoUpdatePayload(details: Record<string, unknown>): AutoUpdatePayload {
  const added = (details["addedPermissions"] ?? {}) as Record<string, unknown>;
  const removed = (details["removedPermissions"] ?? {}) as Record<string, unknown>;
  const addedFs = (added["filesystem"] ?? {}) as Record<string, unknown>;
  const removedFs = (removed["filesystem"] ?? {}) as Record<string, unknown>;
  const out: AutoUpdatePayload = {
    addedPackages: readAddedPackages(details["addedPackages"]),
    needs: readNeeds(details["connectorRequirements"]),
    notes: readNotes(details),
    addedPermissions: {
      network: readStringArray(added["network"]),
      filesystem: {
        read: readStringArray(addedFs["read"]),
        write: readStringArray(addedFs["write"]),
      },
    },
    removedPermissions: {
      network: readStringArray(removed["network"]),
      filesystem: {
        read: readStringArray(removedFs["read"]),
        write: readStringArray(removedFs["write"]),
      },
    },
  };
  const dn = readStringField(details, "displayName");
  if (dn !== undefined) out.displayName = dn;
  const fv = readStringField(details, "fromVersion");
  if (fv !== undefined) out.fromVersion = fv;
  const tv = readStringField(details, "toVersion");
  if (tv !== undefined) out.toVersion = tv;
  const ch = readStringField(details, "channel");
  if (ch !== undefined) out.channel = ch;
  const cl = readStringField(details, "changelog");
  if (cl !== undefined) out.changelog = cl;
  const signature = readSignature(details);
  if (signature !== undefined) out.signature = signature;
  const badge = readPublisherBadge(details);
  if (badge !== undefined) out.badge = badge;
  const reach = readStringField(details, "networkReach");
  if (reach !== undefined) out.networkReach = reach;
  const files = readStringField(details, "fileAccess");
  if (files !== undefined) out.fileAccess = files;
  const quality = readStringField(details, "qualityChange");
  if (quality !== undefined) out.qualityChange = quality;
  if (details["planPermissions"] !== undefined) {
    out.addedUnion = readPermissions(details["planPermissions"]);
  }
  return out;
}
