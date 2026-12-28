/** The gateway's verified fetch and the staged archive it hands over. */

import { createHash } from "node:crypto";
import { readFileSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { IPCClient } from "../../ipc-client/index.ts";
import { stripControlChars as clean } from "../../lib/strip-control-chars.ts";
import {
  ARCHIVE_NAME,
  CloneRefusal,
  type CloneSource,
  optionalString,
  type Plan,
} from "./context.ts";

const STAGING_ROOT_NAME = "registry-clone-staging";
const STAGE_PREFIX = "c-";

// ---- phase 2: the gateway's verified fetch ---------------------------------------------------

function isExpectedError(e: unknown): e is Error {
  if (!(e instanceof Error)) return false;
  const m = e.message;
  return (
    m.includes("ERR_REGISTRY_") ||
    m.includes("ERR_EXTENSION_KEY_REVOKED") ||
    m.includes("ERR_EXTENSION_TAKEN_DOWN")
  );
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function readVerifiedPublisher(v: unknown): CloneSource["verifiedPublisher"] {
  if (typeof v !== "object" || v === null) return null;
  const { github, verifiedAt } = v as { github?: unknown; verifiedAt?: unknown };
  if (typeof github !== "string" || typeof verifiedAt !== "string") return null;
  return { github, verifiedAt };
}

function readReply(raw: unknown): CloneSource {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    id: str(r["id"]),
    version: str(r["version"]),
    channel: str(r["channel"]),
    registry: str(r["registry"]),
    publisherId: str(r["publisherId"]),
    keyFingerprint: str(r["keyFingerprint"]),
    verifiedPublisher: readVerifiedPublisher(r["verifiedPublisher"]),
    packageSha256: str(r["packageSha256"]),
    archivePath: str(r["archivePath"]),
  };
}

export async function fetchSource(client: IPCClient, plan: Plan): Promise<CloneSource> {
  try {
    const raw = await client.call<unknown>("registry.cloneSource", {
      id: plan.id,
      ...optionalString("registry", plan.registry),
      ...optionalString("version", plan.version),
    });
    return readReply(raw);
  } catch (e) {
    if (!isExpectedError(e)) throw e;
    throw new CloneRefusal(clean(e.message), 1);
  }
}

// ---- phase 3: the staged archive -------------------------------------------------------------

/** `<…>/registry-clone-staging/c-*\/package.tgz`, absolute and already normalised. */
function isStagingPath(p: string): boolean {
  if (p === "" || !isAbsolute(p) || resolve(p) !== p) return false;
  const stage = dirname(p);
  return (
    basename(p) === ARCHIVE_NAME &&
    basename(stage).startsWith(STAGE_PREFIX) &&
    basename(dirname(stage)) === STAGING_ROOT_NAME
  );
}

/** Removes only the archive and then its `c-*` directory (non-recursive); failures are ignored. */
function removeStaged(archivePath: string): void {
  try {
    unlinkSync(archivePath);
  } catch {
    /* already gone, or the gateway's sweep will remove it */
  }
  try {
    rmdirSync(dirname(archivePath));
  } catch {
    /* not empty or already gone: left for the gateway's sweep */
  }
}

/** Reads the staged archive ONCE and checks the bytes read; the staged entry is always removed. */
export function takeStagedArchive(src: CloneSource): Buffer {
  if (!isStagingPath(src.archivePath)) {
    throw new CloneRefusal(
      "the gateway returned an unexpected staging path; nothing was written",
      1,
    );
  }
  let bytes: Buffer;
  try {
    bytes = readFileSync(src.archivePath);
  } catch {
    throw new CloneRefusal("the staged package could not be read; nothing was written", 1);
  } finally {
    removeStaged(src.archivePath);
  }
  const sha = createHash("sha256").update(bytes).digest("hex");
  if (sha !== src.packageSha256) {
    throw new CloneRefusal("the staged package changed before it was read; nothing was written", 1);
  }
  return bytes;
}
