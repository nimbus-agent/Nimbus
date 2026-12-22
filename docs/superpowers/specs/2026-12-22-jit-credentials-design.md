# Just-in-time credentials for infrastructure runs (Phase 12 Wave 5)

Two PRs. Slice 1: AWS STS. Slice 2: HashiCorp Vault. Owner ruling 2026-12-22: both ship before Phase 12 closes.

## Why

An approved Terraform or CloudFormation run gets the owner's stored, long-lived AWS key in its child's environment.
Terraform runs provider and module code we did not write; code that copies the key keeps access until the owner
rotates it. With a just-in-time credential the child gets one that dies soon after the run.

## Today

- `lazy-mesh/iac-runner/iac-cloud-env.ts` `loadIacCloudEnv` puts `loadAwsCreds(vault).env` into every `plan`, `init` and
  `apply` child when the aws cloud is granted. `show` gets none.
- `lazy-mesh/iac-runner.ts` `runCfn` does the same for every `cfn` child; `preflightCfn` checks the aws grant, that a credential exists and
  that its region is approved. `loadIacCloudEnv` silently omits an unusable AWS credential; with a role set that refuses.
- These are the only two places an iac child gets an AWS credential. `spawnAndCall` builds the env through
  `extensionProcessEnv` (I1).

## Approaches

- A. Gateway mints, child receives only the session credential (**chosen**). The stored key never enters the child.
- B. Give the child the stored key plus a role profile and let its AWS SDK assume the role. Less code, but the child
  still holds the long-lived key, so it does not solve the problem.
- C. A local credential endpoint the child polls. Survives long runs, but opens a listener that serves secrets and a hole
  in the child's network policy. Not needed: the longest budget (30 min) fits one session.

## Slice 1 — AWS STS

**Opt-in.** `[iac] aws_role_arn = "arn:aws:iam::123456789012:role/NimbusDeploy"`. Read ONCE, when the gateway starts, and
frozen: a change needs a restart, so the source the owner was shown at approval is the one the run uses. Three states: `off`,
`role`, `invalid`. `off` only when no layer's text holds the key at all. The key anywhere other than one well-formed entry in
an exact `[iac]` table is `invalid`: a bad or empty value, a repeat, the dotted `iac.aws_role_arn`, a table header the line
parser does not know, or a config file that exists but cannot be read. `invalid` REFUSES every call that would carry an AWS
credential (aws cloud granted) and leaves Azure, GCP and Kubernetes runs alone. It never means the stored key: an owner who
asked for temporary credentials must not silently get the permanent one. A valid ARN has partition `aws`, `aws-cn` or
`aws-us-gov`, 12 digits, and an IAM role path and name. Role packs cannot set the key.

**Mint.** New `connectors/lazy-mesh/iac-runner/iac-jit-aws.ts`, `mintAwsSession(deps, {role, toolId, budgetMs, region})`:

1. Read the stored credential with `loadAwsCreds`. Not usable: refuse with the existing `noCredential` text.
2. Resolve a concrete region: the stored credential's, else (cfn) the approved one. Missing, or not of the ARN's partition
   (`cn-*` for `aws-cn`, `us-gov-*` for `aws-us-gov`, neither for `aws`): refuse with a text naming `aws.default_region`.
3. Resolve the CLI with the runner's `resolve("aws")` (Terraform runs need it too now); absent: refuse.
4. Append the egress row for the exact host `sts.<region>.amazonaws.com` (`.cn` for China). A failure aborts (I29).
5. Run `<aws> sts assume-role --role-arn <arn> --role-session-name nimbus-<8 hex> --duration-seconds <n> --region <region>
   --endpoint-url https://<host> --output json`, plus `--policy` for a CloudFormation read, through `spawnCapture`, env via
   `extensionProcessEnv` (I1), 30 s timeout. The explicit endpoint holds on every CLI version, so the ledger names the host
   the request goes to. No secret is in argv.
6. Parse strictly: three non-empty string fields and an ISO 8601 `Expiration` later than now plus the run's budget.
7. The gateway began stopping meanwhile: discard and refuse; no child starts.

Return a handle `{ env, expiresAt, sessionName, release() }`. `env` holds exactly `AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION` and `AWS_DEFAULT_REGION`, plus `AWS_CONFIG_FILE` and
`AWS_SHARED_CREDENTIALS_FILE` set to the null device and `AWS_EC2_METADATA_DISABLED=true`, so an SDK does not go looking for
another credential. No `AWS_PROFILE`. The CLI's stderr is never shown or logged; failures map to fixed texts: CLI missing,
timed out, refused by AWS, unreadable answer. `IAC_CLOUD_ENV_NAMES.aws` gains `AWS_SESSION_TOKEN` and `AWS_REGION`.

**Duration.** `max(900, budget + SIGTERM grace + exit wait + 120 s)`: 1988 s for an apply. Over 3600 refuses in code: a
chained role session cannot be longer.

**One session per child**, never cached or reused, so a plan's credential cannot be used by the apply.

**Narrowed for reads.** The three CloudFormation reads (`CFN_READ_TOOLS`) pass the inline session policy
`{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["cloudformation:Describe*","cloudformation:Get*","cloudformation:List*"],"Resource":"*"}]}`. Terraform plans are not narrowed: they may lock remote state.

**Callers.** `loadIacCloudEnv` and `runCfn` take the credential from one function in `iac-jit-aws.ts`, `awsEnvForRun`, which
picks stored or minted. It takes a `beforeMint(region)` check, where `runCfn` refuses an unapproved region or a foreign change
set, so nothing is minted for a call that will be refused. `preflight` (before it records the run, so a refusal leaks no lock)
and `preflightCfn` refuse on `invalid`, a missing region and a missing CLI before the owner is asked; they never mint.

**Release on every path.** `runCfn` gets `runKube`'s `handedOff` guard, which also closes today's scratch-directory leak;
`runTerraform` joins `release()` to `onExited` as soon as the credential resolves. `spawnAndCall` runs `onExited` in a
`finally`, so a failed Windows grant release cannot skip it, and takes an async one; `stop()` awaits it, bounded.

**Shown to the owner.** The approval of a run that will use it says `AWS credential: temporary, role <arn>`; without a role,
nothing changes. Audit: one `credential.jit.mint` row per attempt (tool id, role ARN, session name, expiry, outcome; never a
credential), so a CloudTrail session name can be matched to a Nimbus run.

**Egress.** New `egress_ledger.source_type` member `credential`, an egress class, appended only by
`egress/credential-egress.ts`. Decision recorded in `egress-source-type.ts`: a mint is neither a sync nor a tool call, and
folding it into `iac_cost` would claim a false destination. `COVERAGE_CLASSES` keeps its sorted order (`credential` after
`clip_fetch`); `THIS_BINARY_COVERAGE` says `per-call` in the commit that adds the caller, `ALL_NONE_COVERAGE` `none`. As with
every new class, a `nimbus prove` window that spans the upgrade reads `indeterminate`. No schema change.

**Invariant I68** (static D54): when a JIT source is configured, no iac child's environment carries a stored AWS
credential; a failed or invalid mint refuses the call; a minted credential is held only in memory and only by the call that
minted it. D54: `recordCredentialEgress` is named only by its module and `iac-jit-aws.ts`; `mintAwsSession` only by
`iac-jit-aws.ts`; under `iac-runner*`, `loadAwsCreds` only by `iac-jit-aws.ts`, which gives `preflightCfn` a region and never
a credential.

**Stated bounds.** AWS cannot revoke one session: a leaked one works until it expires (15 to about 35 minutes). Only iac
runs are covered; index syncs and the `aws` connector still use the stored key. Terraform code on macOS or Windows that
can read the owner's `~/.aws` is limited by the sandbox, not by this. The stored key still exists in the Vault, and its
owner should limit it to `sts:AssumeRole`; the docs say how. A stored profile that uses SSO, `source_profile`,
a web identity file or `credential_process` contacts further hosts, which the one ledger row does not name. Not verified against a live AWS account.

## Slice 2 — HashiCorp Vault (own spec before it starts)

A second source behind `awsEnvForRun`: `[iac] aws_vault_path`, Vault's AWS secrets engine. Its `iam_user` leases can be
revoked, so the gateway revokes the lease when the child has exited. That closes the main bound of slice 1. Both keys set
at once: `invalid`. The handle's `release()` is a no-op for STS and
the revocation here.

## Tests

- Config: off, valid (three partitions, a path), and each `invalid` form above; frozen after boot.
- Release runs once on each path: profile build throws, spawn throws, grant release rejects, exit, gateway stop.
- Mint: exact argv and env; no secret in argv; the row is appended before the spawn; an append failure means no spawn; each
  failure text; short expiry refused; stderr never surfaces.
- Runner: with a role, sentinel stored secrets reach no child env for plan, init, apply or any cfn tool; two children get
  two sessions; `invalid` refuses in preflight and in execute; a mint failure releases the run lock and spawns nothing.
- I68 enforcement test, D54 rule test, egress coverage and `nimbus prove` class list.
