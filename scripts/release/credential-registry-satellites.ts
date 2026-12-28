/**
 * The credential manifest's entries for the satellite repositories (nimbus-vscode,
 * nimbus-web-clipper), spread into `CREDENTIAL_REGISTRY` by `credential-registry.ts`,
 * which stays the one exported manifest.
 */

import type { CredentialEntry } from "./credential-registry.ts";

const OWNER = "@AsafGolombek";

export const SATELLITE_REPO_CREDENTIALS: readonly CredentialEntry[] = [
  // --- nimbus-vscode ---
  {
    name: "VSCE_PAT",
    state: "required",
    location: { scope: "repo", repo: "nimbus-vscode" },
    product: "actions",
    type: "pat",
    owner: OWNER,
    consumedBy: [".github/workflows/publish.yml", ".github/workflows/secret-health.yml"],
    maxAgeDays: null,
    hardDeadline: "2027-12-20",
    note: "Azure DevOps PAT, confirmed org-scoped to `asafgolombek` in the ADO portal 2026-07-22 (nimbus-vscode#34) — so the 2026-12-01 GLOBAL-PAT decommission does NOT apply here. An Entra/OIDC migration is not merely unnecessary for that decommission — it is BLOCKED: `vsce publish --azure-credential` authenticates as an Entra service principal, but the backing ADO org (`asafgolombek`) is MSA-backed and has never been connected to a directory, so granting an SP publisher rights fails with TF14045 (identity not found). Attempted end-to-end and torn down 2026-08-12; see docs/credential-hygiene.md for the full finding, and do NOT connect the org to a directory to work around it. The binding date is instead the token's own expiry: regenerated 2026-12-20 (previous expiries 2026-09-20, then 2026-12-15; scope Marketplace → Manage, organization `asafgolombek`), it now expires 2027-12-20, and Marketplace publishing breaks then unless it is regenerated again. Regeneration is routine precisely because the token is org-scoped (global PATs have been uncreatable since 2026-03-15). Deliberately NOT the 2026-12-01 decommission date — that one is not real for us, and recording it instead would have stayed silent past the first expiry, 2026-09-20. Marketplace trusted publishing is still unshipped (microsoft/vsmarketplace#1422).",
  },
  {
    name: "OVSX_PAT",
    state: "required",
    location: { scope: "repo", repo: "nimbus-vscode" },
    product: "actions",
    type: "pat",
    owner: OWNER,
    consumedBy: [".github/workflows/publish.yml", ".github/workflows/secret-health.yml"],
    maxAgeDays: 180,
    hardDeadline: null,
    note: "RETIREABLE by the owner: open-vsx.org has trusted publishing since its server passed v1.2.0 (`curl -s https://open-vsx.org/api/version` answered v1.5.0-ef.1 on 2026-12-28), nimbus-vscode resolves ovsx 1.4.0, and publish.yml already grants `id-token: write`. The steps that are left are in docs/credential-hygiene.md: register the publisher, give publish.yml a mode that leaves OVSX_PAT out and passes --trusted-publishing, prove it with one publish. publish.yml stops when OVSX_PAT is empty, so deleting the secret first would only break the publish. A set OVSX_PAT overrides trusted publishing, so the secret must be REMOVED for the switch to take effect, or it looks done while nothing changed. Rotation on the 180-day age policy until then. When it IS retired, this entry must move to state: forbidden / consumedBy: [] / maxAgeDays: null in the same change that deletes the secret - a deleted secret left at state: required is reported by auditCredentials as a hard missing every week, trading one recurring alert for another.",
  },

  // --- nimbus-web-clipper (store publishing) ---
  ...(
    [
      ["AMO_JWT_ISSUER", "Firefox Add-ons API issuer."],
      ["AMO_JWT_SECRET", "Firefox Add-ons API secret."],
      ["CWS_CLIENT_ID", "Chrome Web Store OAuth client id."],
      ["CWS_CLIENT_SECRET", "Chrome Web Store OAuth client secret."],
      [
        "CWS_EXTENSION_ID",
        "Chrome Web Store extension id (identifier, not a secret, but stored as one).",
      ],
      ["CWS_PUBLISHER_ID", "Chrome Web Store publisher id."],
      ["CWS_REFRESH_TOKEN", "Chrome Web Store refresh token."],
    ] as const
  ).map(
    ([name, note]): CredentialEntry => ({
      name,
      state: "required",
      location: { scope: "repo", repo: "nimbus-web-clipper" },
      product: "actions",
      type: "service-token",
      owner: OWNER,
      consumedBy: [".github/workflows/publish.yml"],
      maxAgeDays: 180,
      hardDeadline: null,
      note,
    }),
  ),
];
