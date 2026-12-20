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
    note: "RETIREABLE once open-vsx.org upgrades — re-checked 2026-09-12, and the previous note here (`no OIDC path at all`) is now FALSE. eclipse-openvsx/openvsx#1534 closed COMPLETED 2026-08-21 and Trusted Publishing shipped in server v1.2.0 (PR #2000, commit d5a01c83) plus `ovsx` CLI v1.2.0; publish.yml already grants the `id-token: write` it needs. BLOCKED on DEPLOYMENT rather than upstream: https://open-vsx.org/api/version reports v1.1.2 — the release immediately before the feature (v1.1.2 shipped 2026-08-20, the merge landed 2026-08-21) — so the trusted-publisher registration UI does not exist on the instance we publish to, and switching would fail the next release instead of removing a secret. The trigger is a one-line check rather than more research: `curl -s https://open-vsx.org/api/version` reporting v1.2.0 or later. Migration steps and the precedence trap (a set OVSX_PAT overrides trusted publishing, so the secret must be REMOVED for the switch to take effect, or it looks done while nothing changed) are in docs/credential-hygiene.md. Rotation on the 180-day age policy until then. When it IS retired, this entry must move to state: forbidden / consumedBy: [] / maxAgeDays: null in the same change that deletes the secret - a deleted secret left at state: required is reported by auditCredentials as a hard missing every week, trading one recurring alert for another. Ordered runbook (the workflow hard-fails on an empty OVSX_PAT, so it needs a controlled-publish mode before the secret can go, and nimbus-vscode's bun.lock pins ovsx 1.1.0, which has no --trusted-publishing flag, so that dependency must be upgraded to >= 1.2.0 first): docs/credential-hygiene.md.",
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
