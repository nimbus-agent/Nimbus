- **2026-12-28: the release check script and the pre-commit hook no longer report success without
  having checked (two shell scripts and their pages; no gateway change).**
  What changed: `nimbus-verify.sh` and `nimbus-verify.ps1` now end with exit code 2 when they are
  given a file name; before, the first ignored the name, checked the release files in the current
  folder and exited 0, and the second did the same with `-NoFetch`. Both scripts now name places
  that do hold the signing fingerprint:
  `docs/release/signing-keys.md`, `docs/README.md`, `docs/release/SIGNING-KEY.asc` and the
  keyserver. The hook `docs/templates/nimbus-pre-commit.sh` read fields that query rows do not have,
  so it never warned and never blocked. It now reads `rawMeta`, leaves resolved incidents out, asks
  for up to 1000 rows, and says so when `jq` is missing.
  Stated bounds: the hook still lets the commit through when `nimbus`, `jq` or the gateway is missing.
  Who must act: people who copied the hook copy it again. In block mode it can now stop a commit.
