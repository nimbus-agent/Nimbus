# I71 — the sealed vault opens only when `nimbus.toml` names it, and nothing falls back

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Rule.** On Linux the owner may keep credentials in one encrypted file instead of the keyring. That store is opened only when the base `nimbus.toml` names it. Every failure stops the gateway: a `[vault]` table that does not parse, a missing, changed or foreign store, a wrong key, a refused key file, no passphrase, a second gateway. No sandboxed child is given the vault folder or the key. A passphrase is typed in a terminal and travels only over a pipe on descriptor 3: never in arguments, the environment, a file, a log or a child of the gateway.

**Why.** Opening the other store on a failure would show every credential as missing, and Nimbus would then write new ones into the wrong place. A key that a connector can read protects nothing.

**Wiring.** `config/vault-backend.ts` `readVaultBackend` (strict, base file only: a pack or profile cannot choose); `vault/factory.ts` (demo first, then the named store); `vault/sealed-file/machine-key.ts` (one descriptor opened with `O_NOFOLLOW` and `O_NONBLOCK` and judged by `fstat`, no symbolic link anywhere in its path, the folders above it, the refused locations, `CREDENTIALS_DIRECTORY` removed from the environment); `passphrase-source.ts` (takes the descriptor's variable out of the environment first, whatever the store; closes the descriptor after one bounded read); `store-lock.ts`; `sealed-file-vault.ts`; `vault-change-key.ts` (its `checkVaultPassphrase` is the one open without the lock, and never writes); `platform/sandbox/hidden-paths.ts` `assertHiddenPathsStayHidden`, called by `wrapWithCwd` in `connectors/lazy-mesh/wrap-server-spec.ts` and by the Linux runner's `spawn`. All under `packages/gateway/src/`. In the CLI: `lib/vault-unlock.ts` (asks, and refuses without a terminal), `lib/spawn-gateway.ts` (starts nothing when a passphrase is needed and none was given), `lib/vault-setup-spawn.ts`.

**Stated bounds.** The byte buffers holding a passphrase are cleared; the strings the terminal prompt makes in the CLI cannot be, and last until that command ends. A process running as the owner, and root, can read the key file or the gateway's memory. The folders above the key are checked once, at the start; the file itself is found again through the open descriptor, so a swapped folder cannot make another file's path pass. The hidden-path check is made in the gateway when it builds the spawn; a link swapped in later is not seen. A damaged store and a wrong key give the same message, since they cannot be told apart.

**Enforced by:** `packages/gateway/src/security-invariants/i71-sealed-vault.test.ts`; the unit tests beside each file; `scripts/ci/headless-linux-smoke.sh` steps 3 and 4 (the released binaries in a container with no keyring; step 4 types the passphrase on a real terminal).

**Anti-patterns.** Reading `[vault]` through the layered config; treating a parse error as "not set"; adding a source that makes the key and keeps it beside the store; binding a new host folder into every sandbox without adding it to `ALWAYS_BOUND_ROOTS`.

**Static rule:** **D57** (see its section below).

## D57 — who may open the sealed vault (tied to I71)

**Statement.** (`scripts/structure-audit/invariants/sealed-vault.ts`, `checkSealedVaultConfinement`; reported in `invariants/report-4.ts`.) Over non-test gateway source, comments stripped:

- **`sealed-vault-one-opener`.** `openSealedVault` is named only by its own module and `vault/factory.ts`.
- **`sealed-vault-key-confined`.** `readMachineKey` and `SealedFileVault` are named only inside `vault/sealed-file/`.
- **`systemd-credential-confined`.** `CREDENTIALS_DIRECTORY` is named only by `machine-key.ts`, which removes it.
- **`vault-passphrase-fd-confined`.** `NIMBUS_VAULT_PASSPHRASE_FD` is named only by `passphrase-source.ts`, which removes it, and by `platform/sandbox/sandbox-policy.ts`, which strips it from sandboxed children.
- **`vault-setup-role-confined`.** `__nimbus-vault-setup` is spelled only by `platform/runtime-layout.ts`.
- **`spawn-env-named`.** Every `Bun.spawn` and `Bun.spawnSync` call names `env`. Without it Bun gives the child the environment the process was started with, so a variable the gateway removed would still reach it.

**Stated bounds.** A text scan: a composed name or an alias made in an allowed file evades it, and the I71 tests are authoritative. `open-sealed-vault.ts` is a rule anchor.
