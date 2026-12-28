/**
 * The credential manifest's optional and absent Nimbus entries (referenced but legitimately unset,
 * or deliberately deleted), spread into `CREDENTIAL_REGISTRY` by `credential-registry.ts`, which
 * stays the one exported manifest.
 */

import type { CredentialEntry } from "./credential-registry.ts";

const OWNER = "@AsafGolombek";

export const NIMBUS_OPTIONAL_CREDENTIALS: readonly CredentialEntry[] = [
  // --- Nimbus: optional / absent ---
  {
    name: "CODECOV_TOKEN",
    state: "forbidden",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "service-token",
    owner: OWNER,
    consumedBy: [],
    maxAgeDays: null,
    hardDeadline: null,
    note: "Deleted 2026-07-21. It never reached Codecov: _test-suite.yml is a reusable workflow and its secrets contract declares SONAR_TOKEN only, so secrets.CODECOV_TOKEN resolved to an empty string there. Uploads authenticate via OIDC (use_oidc + id-token: write). Surfaced as a staleness row (95d vs 90d), but the real finding was redundancy, not age. If this reappears, someone has added a token path where OIDC already works.",
  },
  {
    name: "BENCHER_API_KEY",
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "service-token",
    owner: OWNER,
    consumedBy: [".github/workflows/_perf.yml", ".github/workflows/_perf-reference.yml"],
    maxAgeDays: 180,
    hardDeadline: null,
    note: "Benchmark upload.",
  },
  {
    name: "NIMBUS_CHECKS_TOKEN",
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "pat",
    owner: OWNER,
    consumedBy: [".github/workflows/ci.yml", ".github/workflows/secret-health.yml"],
    maxAgeDays: 90,
    hardDeadline: null,
    note: "Deleted 2026-07-19 after the monitor flagged it dead; workflows fall back to github.token.",
  },
  {
    name: "SCORECARD_TOKEN",
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "pat",
    owner: OWNER,
    consumedBy: [".github/workflows/secret-health.yml"],
    maxAgeDays: 90,
    hardDeadline: null,
    note: "Read-only fine-grained PAT, unset. The line of scorecard.yml that would use it is commented out, so only the weekly health check looks at it.",
  },
  {
    name: "WINDOWS_CERT_PFX_BASE64",
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "signing-key",
    owner: OWNER,
    consumedBy: [".github/workflows/release.yml", ".github/workflows/secret-health.yml"],
    maxAgeDays: null,
    hardDeadline: null,
    note: "Windows code-signing cert; unset today, so .msi ships unsigned.",
  },
  {
    name: "WINDOWS_CERT_PASSWORD",
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "signing-key",
    owner: OWNER,
    consumedBy: [".github/workflows/release.yml", ".github/workflows/secret-health.yml"],
    maxAgeDays: null,
    hardDeadline: null,
    note: "Password for WINDOWS_CERT_PFX_BASE64.",
  },
  {
    name: "APPLE_CERT_P12_BASE64",
    // A `release` ENVIRONMENT secret: the monitor lists repository secrets, where it is
    // legitimately absent, so `optional`.
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "signing-key",
    owner: OWNER,
    consumedBy: [
      ".github/workflows/release.yml",
      ".github/workflows/release-desktop.yml",
      ".github/workflows/desktop-macos-signing-check.yml",
      ".github/workflows/secret-health.yml",
    ],
    maxAgeDays: null,
    hardDeadline: null,
    note: "Developer ID Application + Installer certificates (.p12, base64), in the `release` environment (Phase 9 slice 7a; docs/release/signing-keys.md § macOS Developer ID). Unset: every macOS binary stays ad hoc and the desktop app unsigned.",
  },
  {
    name: "APPLE_CERT_PASSWORD",
    // A `release` ENVIRONMENT secret: the monitor lists repository secrets, where it is
    // legitimately absent, so `optional`.
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "signing-key",
    owner: OWNER,
    consumedBy: [
      ".github/workflows/release.yml",
      ".github/workflows/release-desktop.yml",
      ".github/workflows/desktop-macos-signing-check.yml",
      ".github/workflows/secret-health.yml",
    ],
    maxAgeDays: null,
    hardDeadline: null,
    note: "Password for APPLE_CERT_P12_BASE64, in the `release` environment (Phase 9 slice 7a; docs/release/signing-keys.md § macOS Developer ID).",
  },
  {
    name: "APPLE_TEAM_ID",
    // A `release` ENVIRONMENT secret: the monitor lists repository secrets, where it is
    // legitimately absent, so `optional`.
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "signing-key",
    owner: OWNER,
    consumedBy: [
      ".github/workflows/release.yml",
      ".github/workflows/release-desktop.yml",
      ".github/workflows/desktop-macos-signing-check.yml",
    ],
    maxAgeDays: null,
    hardDeadline: null,
    note: "Apple Developer Team ID, in the `release` environment (Phase 9 slice 7a; docs/release/signing-keys.md § macOS Developer ID). With APPLE_CERT_P12_BASE64 it switches every macOS signer from ad hoc / unsigned to Developer ID.",
  },
  {
    name: "APPLE_DEVELOPER_ID_APP",
    // A `release` ENVIRONMENT secret: the monitor lists repository secrets, where it is
    // legitimately absent, so `optional`.
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "signing-key",
    owner: OWNER,
    consumedBy: [
      ".github/workflows/release.yml",
      ".github/workflows/release-desktop.yml",
      ".github/workflows/desktop-macos-signing-check.yml",
    ],
    maxAgeDays: null,
    hardDeadline: null,
    note: "Developer ID Application identity passed to codesign, in the `release` environment (Phase 9 slice 7a; docs/release/signing-keys.md § macOS Developer ID).",
  },
  {
    name: "APPLE_DEVELOPER_ID_INSTALLER",
    // A `release` ENVIRONMENT secret: the monitor lists repository secrets, where it is
    // legitimately absent, so `optional`.
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "signing-key",
    owner: OWNER,
    consumedBy: [
      ".github/workflows/release.yml",
      ".github/workflows/desktop-macos-signing-check.yml",
    ],
    maxAgeDays: null,
    hardDeadline: null,
    note: "Developer ID Installer identity passed to productsign for the headless .pkg, in the `release` environment (Phase 9 slice 7a; docs/release/signing-keys.md § macOS Developer ID).",
  },
  {
    name: "APPLE_NOTARY_ID",
    // A `release` ENVIRONMENT secret: the monitor lists repository secrets, where it is
    // legitimately absent, so `optional`.
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "signing-key",
    owner: OWNER,
    consumedBy: [
      ".github/workflows/release.yml",
      ".github/workflows/release-desktop.yml",
      ".github/workflows/desktop-macos-signing-check.yml",
    ],
    maxAgeDays: null,
    hardDeadline: null,
    note: "Apple ID for notarytool, in the `release` environment (Phase 9 slice 7a; docs/release/signing-keys.md § macOS Developer ID). Notarization must be Accepted; the desktop leg fails if the certificate is set without it.",
  },
  {
    name: "APPLE_NOTARY_PASSWORD",
    // A `release` ENVIRONMENT secret: the monitor lists repository secrets, where it is
    // legitimately absent, so `optional`.
    state: "optional",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "signing-key",
    owner: OWNER,
    consumedBy: [
      ".github/workflows/release.yml",
      ".github/workflows/release-desktop.yml",
      ".github/workflows/desktop-macos-signing-check.yml",
    ],
    maxAgeDays: null,
    hardDeadline: null,
    note: "App-specific password paired with APPLE_NOTARY_ID, in the `release` environment (Phase 9 slice 7a; docs/release/signing-keys.md § macOS Developer ID).",
  },
  {
    name: "NPM_TOKEN",
    state: "forbidden",
    location: { scope: "repo", repo: "Nimbus" },
    product: "actions",
    type: "service-token",
    owner: OWNER,
    consumedBy: [],
    maxAgeDays: null,
    hardDeadline: null,
    note: "Revoked 2026-07-19. Publishing is OIDC-only; both packages are set to mfa=publish, so a token cannot publish. If this reappears, someone has reintroduced a bypass.",
  },
];
