import { expect } from "bun:test";
import { MockVault } from "../../vault/mock.ts";
import type { ContinuityEntry } from "../continuity/continuity-table.ts";
import { type CredentialOwnerGate, ExtensionCredentialError } from "../extension-credential-set.ts";
import type { ResolvedRunCredentials } from "../extension-credentials.ts";
import type { ExtensionRunGrantRow } from "../run-grant-store.ts";

export const EXT = "com.example.reader";
export const KEY = "ext.ext_com_example_reader.token";
export const SECRET = "s3cr3t-value-do-not-leak";

export function grant(credentialsJson: string): ExtensionRunGrantRow {
  return {
    extension_id: EXT,
    service_id: "ext_com_example_reader",
    version: "1.0.0",
    tree_digest: "d",
    permissions_json: "{}",
    model_access: 0,
    approved_at: 1,
    credentials_json: credentialsJson,
  };
}

export const DECLARED = JSON.stringify({
  api_secret: { env: "READER_API_SECRET", vaultKey: "legacy.reader.secret" },
  token: { env: "READER_TOKEN", vaultKey: KEY },
});

/** A continuity binding for EXT: `api_secret` reuses the legacy `reader` connector's key. */
export const TABLE: readonly ContinuityEntry[] = [
  {
    legacyServiceId: "reader",
    extensionId: EXT,
    publisherKey: "k",
    sourceRootFingerprint: "f",
    credentials: { api_secret: "legacy.reader.secret" },
    expectedPermissions: { network: [], read: [], write: [] },
    itemTypes: [],
  },
];

/** What the installed package resolves to NOW when its binding still holds: exactly `DECLARED`. */
export const LIVE_CREDENTIALS: ResolvedRunCredentials = {
  api_secret: { env: "READER_API_SECRET", vaultKey: "legacy.reader.secret" },
  token: { env: "READER_TOKEN", vaultKey: KEY },
};

export type Live = { credentials: ResolvedRunCredentials; binding: ContinuityEntry | undefined };

/** The binding holds: the live derivation equals the grant and names the `reader` entry. */
export const liveBound = (): Live | undefined => ({
  credentials: LIVE_CREDENTIALS,
  binding: TABLE[0],
});

type GateCall = { type: string; payload: Record<string, unknown> };

export function recordingGate(answer: boolean): { gate: CredentialOwnerGate; calls: GateCall[] } {
  const calls: GateCall[] = [];
  return {
    calls,
    gate: async (action) => {
      calls.push(action);
      return answer;
    },
  };
}

export function deps(
  row: ExtensionRunGrantRow | null,
  gate: CredentialOwnerGate,
  vault = new MockVault(),
): {
  vault: MockVault;
  readGrant: (id: string) => ExtensionRunGrantRow | null;
  gate: CredentialOwnerGate;
  continuityTable: readonly ContinuityEntry[];
  liveCredentials: (id: string) => Live | undefined;
} {
  return {
    vault,
    readGrant: (id) => (id === EXT ? row : null),
    gate,
    continuityTable: TABLE,
    liveCredentials: liveBound,
  };
}

export async function refusal(p: Promise<unknown>): Promise<ExtensionCredentialError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ExtensionCredentialError);
    return e as ExtensionCredentialError;
  }
  throw new Error("expected a refusal");
}
