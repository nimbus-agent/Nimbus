- **2026-12-29: the pages about checking a download say where the primary signing key is kept.**
  What changed: `docs/release/signing-keys.md` describes the two parts of the release key. The primary key, whose
  fingerprint users compare, only certifies the signing subkey, and its private half is kept offline by the project
  owner. The release workflows hold only the subkey, which expires on 2028-05-04. `docs/verify-release-integrity.md`,
  `docs/ci-secrets.md` and the website page "Verify your download" say the same and explain why `gpg --verify` names a
  second fingerprint. What replacing only the subkey means for people who imported the key is written down as well.
  Stated bounds: that the primary key is offline is the owner's own statement. From outside one can check only that a
  release is signed by the subkey.
  Who must act: nobody.
