# I68 — an infrastructure run gets a temporary AWS credential, never the stored one, once the owner names a source

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:** When the owner names a source under `[iac]` (`aws_role_arn` for AWS STS, or `aws_vault_path` with `vault_addr` for HashiCorp Vault), no child the iac runner starts carries the stored AWS credential or the HashiCorp token. Each child that needs AWS gets its own temporary credential, asked for after an I29 egress row, and any failure on the way refuses the call. Nothing falls back to the stored key. A credential that can be revoked is revoked once its child is gone.

In detail:

- **The setting is read once, at boot** (`config/iac-aws-source.ts`), from the owner's own files (the last one that names any of the keys gives all of it; a role pack cannot set them), so the source an approval shows is the one its run uses. It is `off`, `role`, `vault` or `invalid`. Any mention of a key that is not one well-formed entry of an exact `[iac]` table (both sources at once, half of the HashiCorp pair, an address that is not plain `https` (or `http` to this machine), a repeat, the dotted form, an inline table, an empty value, an unreadable file) is `invalid`, and `invalid` refuses: an owner who asked for temporary credentials never silently gets the permanent one.
- **Refusals the gateway can see come first** (`IacAwsCredentials.refusal`, in both preflights, before the owner is asked): an invalid setting, no stored credential to ask with, no region, no `aws` or `vault` command, a lease record that cannot be read.
- **The STS request** (`mintAwsSession`) runs `aws sts assume-role` with the stored credential in that one command's environment (`extensionProcessEnv`, I1), never in its arguments, against `https://sts.<region>.amazonaws.com` named outright, so a configured endpoint cannot send it to a host the ledger row does not name. The `credential` egress row is written before it; a failed append means no request.
- **The session** outlives the tool's time budget, forced stop and exit wait (15 minutes at least, one hour at most; longer refuses), and one that would expire within the budget is refused. A CloudFormation read's session also carries a read-only policy.
- **The HashiCorp Vault request** (`IacVaultJit`) runs `vault read` with the stored token in that one command's environment, never in its arguments, with redirects and retries off so the row names the host that was asked. A blank token refuses, because the CLI would otherwise look for one of its own. Neither output stream is ever shown or logged.
- **Giving it back.** An answer with no session token is an IAM user's key. Its lease is recorded on disk (the id, never the credential) before anything else can fail, and revoked when the child has exited, or at once when none starts. The revocation never holds the run's directory. A lease that could not be revoked stays recorded, is tried again at the next request and at the next boot, and is counted in the next approval. A running child's lease is never swept: this process knows its own, and nothing is swept while a child of an earlier gateway may still be running.
- **The child** gets the credential's values and the region, with `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` set to the null device and `AWS_EC2_METADATA_DISABLED=true`, so an SDK does not go looking for another credential.
- **What is recorded:** one `credential.jit.mint` audit row per request that got an answer or failed (`minted`, `failed`, `unusable`), with the tool, the role or path, the request's name and the expiry, and one `credential.jit.revoke` row per revocation, with the lease id. Never a credential, and never the CLI's own error text, which can name accounts and users.

**Why:** an infrastructure child runs provider and module code from the internet with the owner's cloud credential in its environment. On macOS and Windows the sandbox cannot hold it to named hosts, so that code could send the credential anywhere. A session that dies within the hour is worth far less than a key that works until someone rotates it.

**Wired at:**

- `packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-aws-credentials.ts` — `IacAwsCredentials`, the runner's one door: `refusal`, `forRun`, `note`, `settle`.
- `packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-jit-aws.ts` — the stored credential and `mintAwsSession`.
- `packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-jit-vault.ts` — `IacVaultJit`; its lease record is `iac-jit-leases.ts`.
- `packages/gateway/src/connectors/lazy-mesh/iac-runner.ts` — both preflights, the Terraform children (through `iac-runner/iac-cloud-env.ts`), `runCfn`, and the release in `spawnAndCall`.
- `packages/gateway/src/platform/assemble/iac-cost-boot.ts` — `iacAwsJitOptions`, spread into the mesh by `platform/assemble/scheduler-mesh.ts`.
- `packages/gateway/src/egress/credential-egress.ts` — the one `credential` appender.

**Static rule:** **D54** (see its section below).

**Anti-patterns:**

- Reading `invalid` as `off`, or catching a failed request and continuing with the stored key.
- Calling `loadAwsCreds` in the runner "for the region": `awsCredentialFacts` returns the region and never the credential.
- Reusing one session for two children, or keeping one after its child.
- Asking for a credential before something else that can still fail, or adding a way out after it that does not release.
- Awaiting a revocation where a run's directory is held.
- Reading the setting again at run time: the approval would show one role and the run use another.
- Putting the CLI's stderr in an error, a log or an audit row.

**Enforced by:** `packages/gateway/src/security-invariants/i68-iac-aws-session.test.ts` — through the real runner with stored sentinel values: no child of a plan, init or CloudFormation read holds one, and each child has its own session; the egress row exists when the command starts, and a failed append starts neither command nor child; every failure gives its fixed text, starts no child and frees the directory; an invalid setting refuses in the preflight and in the call; every tool's session fits its budget and AWS's limit; the boot hands the mesh the setting. `packages/gateway/src/security-invariants/i68-iac-vault-credential.test.ts` does the same for HashiCorp Vault and checks that each credential is given back on every way out. `packages/gateway/src/connectors/lazy-mesh/iac-runner/iac-jit-vault.test.ts` covers the command, the answers and the leases, `packages/gateway/src/config/iac-aws-source.test.ts` the setting's spellings.

**Stated bounds:**

- **The stored key is only as weak as the owner makes it.** With a role, Nimbus still holds it to ask for sessions. The gain is complete once the owner limits it to `sts:AssumeRole` on the role.
- **AWS only, and only infrastructure runs.** Azure and Google Cloud children and the cost syncs use the stored credential as before. The AWS connectors' tools use the stored access keys, or the credential the gateway exports from a stored profile.
- **Nimbus does not take a session back.** A leaked one works until it expires, at most an hour, unless the owner revokes the role's active sessions in AWS (the `AWSRevokeOlderSessions` policy, which denies every session issued before a given `aws:TokenIssueTime`). HashiCorp Vault's STS role types are the same; only an `iam_user` credential is revoked.
- **A lease the gateway never learned of is not revoked.** When the answer is lost, or the gateway is killed before it writes the record, the credential lives until HashiCorp Vault ends the lease: 32 days unless the owner shortens it.
- **HashiCorp Vault's own calls to AWS are not in the ledger.** Nimbus sees only its request to HashiCorp Vault.
- **The null-device files are a default, not a wall.** Provider code can still read what the sandbox lets it read.
- **The `aws` and `vault` commands are the owner's.** `aws` runs unsandboxed, as the owner, and reads the owner's AWS config (a stored `profile` needs it); a `credential_process` there runs too. `vault` runs unsandboxed as well.

## D54 — the source of an infrastructure child's AWS credential (Phase 12 Wave 5; tied to I68)

**Statement.** (`scripts/structure-audit/invariants/iac-aws-credential.ts`, `checkIacAwsCredentialConfinement`; reported in `invariants/report-4.ts`.) Over non-test gateway source, comments stripped:

- **`credential-appender-confined`.** `recordCredentialEgress` appears only in `egress/credential-egress.ts` and in its three callers: `iac-jit-aws.ts` and `iac-jit-vault.ts` in `connectors/lazy-mesh/iac-runner/`, and `connectors/lazy-mesh/aws-tool-credential.ts`, which resolves a stored profile for the AWS connectors' tools and never for an infrastructure child.
- **`iac-stored-aws-credential-confined`.** In `connectors/lazy-mesh/iac-runner.ts` and its folder, the stored AWS credential is read only by `iac-jit-aws.ts`: `loadAwsCreds`, `awsCredentialsExtra`, a `readConnectorSecret` call for `aws` and the credential's Vault keys appear nowhere else.
- **`hashicorp-token-confined`.** The Vault key `hashicorp_vault.token` is spelled as a string only in `iac-jit-vault.ts`.

**Stated bounds.** A text scan: an alias or a key built at run time evades it, and the runtime test under I68 is authoritative. The three source files are rule anchors.
