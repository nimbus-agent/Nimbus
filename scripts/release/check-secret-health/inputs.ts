/** Builds what one run checks, and the rows it adds, from the workflow's environment. */

import { auditCredentials } from "../credential-audit";
import { enumerateSecrets } from "../credential-enumerate";
import { CREDENTIAL_REGISTRY } from "../credential-registry";
import { decodeGpgExpiry, decodePkcs12Expiry } from "./cert-decoders.ts";
import { classifyAppMint, type PatStrategy } from "./pat-probe.ts";
import { classifyProvenanceOutcome, composeProvenanceDetail } from "./provenance-status.ts";
import type { HealthRow } from "./report.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** The personal access tokens, each with how much it has to be able to do. */
export function patChecks(env: Env) {
  const pats: readonly { env: string; token: string | undefined; strategy: PatStrategy }[] = [
    {
      env: "WINGET_PAT",
      token: env["WINGET_PAT"],
      // `public_repo` alone is NOT enough. wingetcreate syncs its fork of
      // microsoft/winget-pkgs before submitting, and GitHub refuses a token-attributed
      // write that creates or updates files under `.github/workflows/` unless the token
      // also carries `workflow`. winget-pkgs commits workflow files regularly, so a
      // `public_repo`-only PAT works until the first such upstream commit and then fails
      // every release with wingetcreate's opaque "The forked repository could not be
      // synced with the upstream commits" — which is what froze the winget manifest at
      // 1.19.1 from 2026-08-04 (v1.20.0) until 2026-08-09.
      strategy: { kind: "scopes", required: ["public_repo", "workflow"] } as PatStrategy,
    },
    {
      env: "NIMBUS_CHECKS_TOKEN",
      token: env["NIMBUS_CHECKS_TOKEN"],
      strategy: { kind: "alive" } as PatStrategy,
    },
    {
      env: "SCORECARD_TOKEN",
      token: env["SCORECARD_TOKEN"],
      strategy: { kind: "alive" } as PatStrategy,
    },
  ];
  return pats;
}

/** The signing certificates and key, and the reader of each one's expiry. */
export function certChecks(env: Env) {
  return [
    {
      name: "GPG_SIGNING_SUBKEY",
      secretEnv: "GPG_SIGNING_SUBKEY",
      passwordEnv: "GPG_PASSPHRASE",
      present: Boolean(env["GPG_SIGNING_SUBKEY"]),
      decode: decodeGpgExpiry,
    },
    {
      name: "WINDOWS_CERT_PFX_BASE64",
      secretEnv: "WINDOWS_CERT_PFX_BASE64",
      passwordEnv: "WINDOWS_CERT_PASSWORD",
      present: Boolean(env["WINDOWS_CERT_PFX_BASE64"]),
      decode: decodePkcs12Expiry,
    },
    {
      name: "APPLE_CERT_P12_BASE64",
      secretEnv: "APPLE_CERT_P12_BASE64",
      passwordEnv: "APPLE_CERT_PASSWORD",
      present: Boolean(env["APPLE_CERT_P12_BASE64"]),
      decode: decodePkcs12Expiry,
    },
  ];
}

/** The rows that come from steps the workflow already ran: the App mint and the two provenance checks. */
export function workflowRows(env: Env): readonly HealthRow[] {
  const appMintRow: HealthRow = {
    name: "RELEASE_BOT_APP",
    kind: "pat",
    status: classifyAppMint(env["APP_MINT_STATUS"] ?? ""),
    detail: "scoped mint: Nimbus+homebrew-tap+scoop-bucket+linux-repo",
  };
  const provenanceRows: HealthRow[] = [
    {
      name: "@nimbus-dev/sdk",
      kind: "provenance",
      status: classifyProvenanceOutcome(env["SDK_PROVENANCE_STATUS"] ?? ""),
      detail: composeProvenanceDetail(env["SDK_VERSION"] ?? "", env["SDK_PROVENANCE_DETAIL"] ?? ""),
    },
    {
      name: "@nimbus-dev/client",
      kind: "provenance",
      status: classifyProvenanceOutcome(env["CLIENT_PROVENANCE_STATUS"] ?? ""),
      detail: composeProvenanceDetail(
        env["CLIENT_VERSION"] ?? "",
        env["CLIENT_PROVENANCE_DETAIL"] ?? "",
      ),
    },
  ];
  return [appMintRow, ...provenanceRows];
}

export async function inventoryRows(
  auditorToken: string,
  enumerate: typeof enumerateSecrets = enumerateSecrets,
): Promise<readonly HealthRow[]> {
  // The auditor token is minted by the workflow and passed in; without it the
  // inventory check is skipped rather than reported as "no secrets found",
  // which would fire `missing` for every declared credential at once.
  const inventoryRows: HealthRow[] = [];
  if (auditorToken) {
    // No repo list is passed: enumerateSecrets discovers every repo the auditor
    // App can see. Deriving it from the manifest would only look where the
    // manifest already points, which is precisely where an undocumented secret
    // is NOT.
    const { secrets, errors } = await enumerate({ token: auditorToken });
    for (const e of errors) {
      inventoryRows.push({
        name: "inventory",
        kind: "inventory",
        status: "undocumented",
        detail: `enumeration failed: ${e} — inventory is incomplete, treat as unverified`,
      });
    }
    inventoryRows.push(...auditCredentials(CREDENTIAL_REGISTRY, secrets, new Date()));
  } else {
    inventoryRows.push({
      name: "inventory",
      kind: "inventory",
      status: "audit-overdue",
      detail: "AUDITOR_TOKEN not provided — credential inventory not checked this run",
    });
  }
  return inventoryRows;
}
