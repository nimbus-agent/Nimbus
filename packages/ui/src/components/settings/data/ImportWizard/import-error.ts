/** What a failed `data.import` means to the owner, and the shape check of a recovery-seed word. */

import type { DataImportVersionIncompatibleData } from "../../../../ipc/types";
import { JsonRpcError } from "../../../../ipc/types";

export type AuthMethod = "passphrase" | "recoverySeed";

export function looksLikeBip39Word(v: string): boolean {
  return /^[a-z]{3,8}$/.test(v.trim());
}

type ImportErrorResult =
  | { step: "error-terminal"; copy: string; deepLink: string | null; errorKind: "terminal" }
  | {
      step: "error-retryable";
      copy: string;
      errorKind: "validation" | "rpc_failed";
      errorMessage?: string;
    };

export function classifyImportError(err: unknown, authMethod: AuthMethod): ImportErrorResult {
  const rpcErr = err instanceof JsonRpcError ? err : null;
  if (rpcErr?.payload.code === -32010) {
    const data = rpcErr.payload.data as DataImportVersionIncompatibleData | undefined;
    if (data?.relation === "archive_newer") {
      return {
        step: "error-terminal",
        copy: "This backup is from a newer Nimbus. Update Nimbus, then retry.",
        deepLink: "/settings/updates",
        errorKind: "terminal",
      };
    }
    return {
      step: "error-terminal",
      copy: "This backup is from an older, unsupported Nimbus. No migration path in v0.1.0.",
      deepLink: null,
      errorKind: "terminal",
    };
  }
  if (rpcErr?.payload.code === -32003) {
    return {
      step: "error-terminal",
      copy: "Archive is corrupt or tampered. No changes made.",
      deepLink: null,
      errorKind: "terminal",
    };
  }
  if (rpcErr?.payload.code === -32002) {
    const copy =
      authMethod === "passphrase"
        ? "Could not decrypt with that passphrase. Check and retry."
        : "Could not decrypt with that recovery seed. Check each word and retry.";
    return { step: "error-retryable", copy, errorKind: "validation" };
  }
  return {
    step: "error-retryable",
    copy: `Import failed — your data was not changed. ${(err as Error).message}`,
    errorKind: "rpc_failed",
    errorMessage: (err as Error).message,
  };
}
