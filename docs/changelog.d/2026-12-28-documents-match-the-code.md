- **2026-12-28: the guides, the security page and the skills say what the code does (docs only).**
  What changed: some public statements now promise less, because the code does less. The FAQ said
  telemetry has no identifiers (it carries a random installation id, the version, the platform and
  the names of connectors and enabled extensions; it stays off by default) and that only metadata is
  stored (item text up to 16,384 characters is stored by default). The approval guide said "no
  exceptions" (standing approval rules are one). "Verify your download" said the signing key never
  left one workstation (CI signs with a subkey). `docs/SECURITY.md` was wrong about the export
  cipher, the `.entropy` file, the macOS Keychain and the update signature. Three sample sessions
  that no gateway produced are gone. Sign-in commands on the connector pages carry the options they
  need, and controls that do not exist are gone from the guides. The CI template for extension
  authors uses Bun 1.4.
  Stated bounds: `docs/architecture.md`, `docs/cli-reference.md` and `docs/schema-reference.md` are
  corrected in a later change.
  Who must act: nobody.
