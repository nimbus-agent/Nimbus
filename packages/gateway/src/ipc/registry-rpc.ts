import {
  publisherKeyFingerprint,
  RegistryError,
  registryIndexDigest,
} from "@nimbus-dev/registry-format";
import { dbTransaction } from "../db/write.ts";
import { fetchUnpinnedIndex, fetchVerifiedIndex } from "../extensions/registry/registry-fetch.ts";
import {
  assertRegistryNameNotReserved,
  deleteRegistry,
  getRegistry,
  insertRegistry,
  listExtensionIdsFromRegistry,
  listRegistries,
  type RegistryRow,
  recordRegistryFetch,
} from "../extensions/registry/registry-store.ts";
import { TrustBlockError } from "../extensions/trust/trust-blocks.ts";
import { asRecord } from "./connector-rpc-shared.ts";
import { handleCloneSource } from "./registry-rpc/clone-source.ts";
import { handleInfo } from "./registry-rpc/info.ts";
import { handleInstall } from "./registry-rpc/install.ts";
import { FINGERPRINT_RE, invalidParams, requireFetch, stringParam } from "./registry-rpc/params.ts";
import { handleSearch } from "./registry-rpc/search.ts";
import type { Hit, Miss, RegistryRpcOptions } from "./registry-rpc/types.ts";
import { RpcMethodError } from "./server/rpc-error.ts";

export type {
  RegistryFetchBag,
  RegistryOwnerGate,
  RegistryRpcOptions,
} from "./registry-rpc/types.ts";

/** A registry whose index is older than this reads `stale` in `registry.list`. */
export const REGISTRY_STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAX_NAME_LENGTH = 32;

function requireName(rec: Record<string, unknown> | undefined): string {
  const name = stringParam(rec, "name");
  // The built-in official registry's name, refused outright and first: no URL or key makes it
  // addable (that would be a second way to add the same trust root), and no spelling of it reaches
  // the name rule, a fetch or the owner's prompt.
  assertRegistryNameNotReserved(name);
  if (name.length > MAX_NAME_LENGTH || !NAME_RE.test(name)) {
    throw invalidParams(
      `name must match [a-z0-9][a-z0-9-]* and be at most ${MAX_NAME_LENGTH} characters`,
    );
  }
  return name;
}

/** Trim + lowercase, then require the `publisherKeyFingerprint` shape. Done HERE, not in the CLI. */
function normalizeFingerprint(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const fp = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!FINGERPRINT_RE.test(fp)) {
    throw new RegistryError(
      "ERR_REGISTRY_FINGERPRINT_MISMATCH",
      "a registry fingerprint must be 32 hex characters",
    );
  }
  return fp;
}

async function handleAdd(
  rec: Record<string, unknown> | undefined,
  o: RegistryRpcOptions,
): Promise<Hit> {
  const name = requireName(rec);
  const url = stringParam(rec, "url");
  const wanted = normalizeFingerprint(rec?.["fingerprint"]);
  const ownerGate = o.ownerGate;
  if (ownerGate === undefined) {
    throw new RpcMethodError(-32603, "registry.add requires the owner's HITL gate");
  }
  const fetch = requireFetch(o.fetch);
  const clash = listRegistries(o.db).find((r) => r.name === name || r.url === url);
  if (clash !== undefined) {
    throw new RegistryError(
      "ERR_REGISTRY_EXISTS",
      clash.name === name
        ? `a registry named "${name}" is already added`
        : `the registry at ${url} is already added as "${clash.name}"`,
    );
  }
  // Fetched BEFORE the prompt and before anything is stored: the owner is shown what the registry
  // really serves, and the fetch is ledgered even if they then decline.
  const index = await fetchUnpinnedIndex({ ...fetch, db: o.db }, { name, url });
  const rootFingerprint = publisherKeyFingerprint(index.rootKey);
  if (wanted !== undefined && wanted !== rootFingerprint) {
    throw new RegistryError(
      "ERR_REGISTRY_FINGERPRINT_MISMATCH",
      `the registry's root key fingerprint is ${rootFingerprint}, not ${wanted}`,
    );
  }
  const extensionCount = Object.keys(index.extensions).length;
  const summary = { name, url, rootFingerprint, extensionCount, generatedAt: index.generatedAt };
  // Field names deliberately avoid key/auth/token: the executor redacts those in the prompt.
  const approved = await ownerGate({ type: "registry.add", payload: { ...summary } });
  if (!approved) {
    throw new RegistryError(
      "ERR_REGISTRY_ADD_NOT_APPROVED",
      "the owner declined to add the registry",
    );
  }
  // One transaction: an approved add never leaves a row without its recorded first fetch.
  const indexSha256 = registryIndexDigest(index);
  dbTransaction(o.db, () => {
    insertRegistry(o.db, {
      name,
      url,
      rootKey: index.rootKey,
      rootFingerprint,
      lastSequence: index.sequence,
      lastGeneratedAt: index.generatedAt,
      addedAt: fetch.now(),
      lastIndexSha256: indexSha256,
    });
    recordRegistryFetch(
      o.db,
      name,
      index.rootKey,
      index.sequence,
      index.generatedAt,
      fetch.now(),
      indexSha256,
    );
  });
  return { kind: "hit", value: summary };
}

function handleList(o: RegistryRpcOptions): Hit {
  const now = o.fetch?.now() ?? Date.now();
  const registries = listRegistries(o.db).map((r) => {
    const generated = Date.parse(r.lastGeneratedAt);
    return {
      name: r.name,
      url: r.url,
      rootFingerprint: r.rootFingerprint,
      // Counted only by refresh/search; `list` reads the database and never fetches.
      extensionCount: null,
      lastFetchedAt: r.lastFetchedAt,
      generatedAt: r.lastGeneratedAt,
      stale: !Number.isFinite(generated) || now - generated > REGISTRY_STALE_AFTER_MS,
    };
  });
  return { kind: "hit", value: { registries } };
}

type RefreshResult = {
  name: string;
  ok: boolean;
  error?: string;
  sequence?: number;
  extensionCount?: number;
};

async function handleRefresh(
  rec: Record<string, unknown> | undefined,
  o: RegistryRpcOptions,
): Promise<Hit> {
  const fetch = requireFetch(o.fetch);
  let targets: RegistryRow[];
  // The owner's registries only, by design: `refresh` maintains the owner's list (what `registry
  // list` shows), and the built-in registry is fetched and verified on every use instead.
  if (rec?.["name"] === undefined) {
    targets = listRegistries(o.db);
  } else {
    const name = stringParam(rec, "name");
    const one = getRegistry(o.db, name);
    if (one === undefined) {
      throw new RegistryError("ERR_REGISTRY_NOT_FOUND", `no registry named "${name}"`);
    }
    targets = [one];
  }
  // Each registry is fetched, verified and recorded on its own row, so they refresh concurrently;
  // one failing never affects another, and results keep the targets' order.
  const results = await Promise.all(
    targets.map(async (reg): Promise<RefreshResult> => {
      try {
        const index = await fetchVerifiedIndex({ ...fetch, db: o.db }, reg);
        return {
          name: reg.name,
          ok: true,
          sequence: index.sequence,
          extensionCount: Object.keys(index.extensions).length,
        };
      } catch (e) {
        return {
          name: reg.name,
          ok: false,
          error: e instanceof Error ? e.message : String(e),
        };
      }
    }),
  );
  return { kind: "hit", value: { results } };
}

function handleRemove(rec: Record<string, unknown> | undefined, o: RegistryRpcOptions): Hit {
  const name = stringParam(rec, "name");
  const orphanedExtensions = listExtensionIdsFromRegistry(o.db, name);
  const removed = deleteRegistry(o.db, name);
  return { kind: "hit", value: { removed, orphanedExtensions: removed ? orphanedExtensions : [] } };
}

/** The `registry.*` client methods (CLI-only). A registry error is surfaced with its `ERR_` code. */
export async function dispatchRegistryRpc(o: RegistryRpcOptions): Promise<Hit | Miss> {
  const rec = asRecord(o.params);
  try {
    switch (o.method) {
      case "registry.add":
        return await handleAdd(rec, o);
      case "registry.list":
        return handleList(o);
      case "registry.refresh":
        return await handleRefresh(rec, o);
      case "registry.remove":
        return handleRemove(rec, o);
      case "registry.install":
        return await handleInstall(rec, o);
      case "registry.search":
        return await handleSearch(rec, o);
      case "registry.info":
        return await handleInfo(rec, o);
      case "registry.cloneSource":
        return await handleCloneSource(rec, o);
      default:
        return { kind: "miss" };
    }
  } catch (e) {
    if (e instanceof RegistryError || e instanceof TrustBlockError) {
      throw new RpcMethodError(-32000, e.message);
    }
    throw e;
  }
}
