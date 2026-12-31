# Security findings and protection

Findings from scanners in one list, a scan for secrets, customer data that must not leave, decoy credentials and the emergency stop. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## `nimbus security <target>`

The nineteenth built-in agent: the **open scanner findings** (Snyk, Semgrep, SonarQube issues and security hotspots, Wiz, Trivy when it is switched on ([below](#trivy-trivy)), GitGuardian and [GitHub's own alerts](#githubs-own-alerts)) of one service, repository, team or the whole index, ranked and read from the local index only.

```bash
nimbus security                        # the whole index
nimbus security pay                    # a service id, else a repository
nimbus security acme/pay --severity high --limit 10
nimbus security --repo scan            # a repository named like a subcommand
nimbus security --team @acme/payments --json
```

**Target.** A bare `<target>` is a declared or catalog service id first (exact, then a unique case-insensitive match), else a repository: `<forge>:<owner>/<repo>` (`github`, `gitlab` or `bitbucket`) or `owner/name`, which means `github:owner/name`. `--service`, `--repo` and `--team` force one form; give at most one of the target and those three. An unknown service or an unparseable repository is refused before the brief starts, and a name that is a connector (`snyk`) says so.

**Options:**

| Flag | Description |
|---|---|
| `--service <id>` | A declared service id. Unlike `nimbus security scan --service`, which filters the scan by **connector** id. |
| `--repo <repo>` | A repository. The way to reach one named `scan`, `help` or `triage`. |
| `--team <owner>` | The repositories of the services an owner owns. |
| `--severity <level>` | The lowest severity listed: `critical`, `high`, `medium`, `low` or `info` (default). |
| `--limit <n>` | Findings per section, 1 to 100 (default 20). |
| `--include-suppressed` | Also rank suppressed findings. |
| `--json` | Print the typed findings instead of the brief. |

**Reserved words.** `scan` (the local secrets scan below), `help` and `triage` ([below](#nimbus-security-triage)) as the first word are subcommands. Help goes first: `nimbus security help` or `nimbus security --help`; after a target (`nimbus security pay --help`) it is refused, printing the usage on stderr and exiting 1.

**Output (Markdown):** `# Security · <scope>`, `## Summary`, then `## Top findings` (each with its sources, age, exploit signal, fixed version, the owners of every service claiming the repository, and the item id of its first finding, which `nimbus security triage` takes), `## By service`, `## Fixable now`, `## Unattributed`, `## Coverage` and `## Gaps`.

**Stated bounds.** A repository of the target with no scanner finding in any state (open, suppressed or resolved) is listed under `## Coverage` as "no scanner findings in any state": the index cannot tell a clean repository from one no scanner covers. Only GitHub's own alerts say more: a repository whose three lists were read to their end is not listed there. Findings whose repository is unknown are never attributed to a service; the **index-wide** count of them is printed in `## Unattributed` whatever the target. **Local socket only:** the agent is not on HTTP, ChatOps, MCP or the desktop allowlist and is refused over LAN, because a ranked map of exploitable weaknesses is exfiltration-class. The brief goes to the calling session alone, and its `## Summary` rewrite, when synthesis is on, uses a local model even under `[agents] synthesis = "allow-remote"`. A CLI call writes no egress row (the desktop cannot call it). The gateway serves the brief only to a connection that declared `cli` or `ui`: an `mcp`, editor or undeclared socket client is refused.

## GitHub's own alerts

Where GitHub is connected, Nimbus reads the security alerts GitHub itself keeps for your watched repositories: **Dependabot** (a dependency with a known vulnerability), **code scanning** (CodeQL and every tool that uploads its results) and **leaked secrets**. Nothing has to be switched on in Nimbus; the token must be allowed to read them ([which rights](../../packages/docs/src/content/docs/connectors/github.mdx)).

`## Coverage` says what was read, one line per repository, or for the whole index one line per list:

```text
- github:acme/api: Dependabot read; code scanning not allowed; leaked secrets off
- GitHub Dependabot: read for 12 repositories, not allowed for 3
```

| Word | Meaning |
|---|---|
| `read` | Read to its end. |
| `read in part` | More than 500 open alerts, or more changes than fit; the newest are there. |
| `last read days ago` | Nothing was read for two days or more, for example because the token has expired. |
| `not read yet` | Its turn has not come. With 50 repositories the first round takes about an hour. |
| `could not be read` | The request failed. It is tried again after an hour. |
| `off` | GitHub says the feature is not switched on for the repository. |
| `not allowed` | GitHub says the token may not read it. `## Gaps` names the missing right. |
| `off or not allowed` | GitHub does not say which of the two. |

When anything in the target was not read, a sentence above the summary says so.

**Leaked secrets.** Nimbus asks GitHub to leave the secret out of its answer and never reads it, nor any comment on the alert (invariant I74). You see the kind of secret, the file and the line. GitHub does not rate them, so the reason line says `high (Nimbus's rating)`; it is critical when GitHub says that the secret still works or was seen in public.

**Stated bounds.** At most 50 watched repositories, and 500 open alerts per list. Code scanning covers the default branch, and only alerts with a security rating. A changed state is seen within about an hour and a half with 50 repositories, a changed severity within a day. `nimbus connector sync github_security` does not wait: it reads the lists whole, those that waited longest first, as many as fit into 60 requests; run it again for the rest. In a list with more than 500 open alerts, more than 500 changes between two reads are not all seen. GitHub's list leaves out its generic patterns (private keys, passwords and connection strings, for example), so Nimbus does not see those alerts. When a list is switched off or the token loses the right, the alerts read before stay as they were. "Open N days" counts from the day Nimbus first saw the alert. A CVE that a tool such as Trivy uploaded to code scanning names no package, so it can be listed beside Dependabot's report of the same one; `## Gaps` says how many there are. An alert cannot be triaged from Nimbus. Not run against a GitHub Enterprise Server, nor against a repository with real leaked secrets.

## `nimbus posture`

The twenty-first built-in agent: the **open cloud, runtime and infrastructure-as-code risks** of a cloud account, a cluster or a target you declare, ranked from the local index only.

```bash
nimbus posture                         # every cloud finding, the cluster, every declared repository
nimbus posture aws-prod                # a declared target, else a cloud account id or name, else the cluster's context
nimbus posture aws-prod --severity high --limit 10 --json
```

| Flag | Description |
|---|---|
| `--severity <level>` | The lowest severity listed: `critical`, `high`, `medium`, `low` or `info` (default). |
| `--limit <n>` | Risks in the ranked list, 1 to 100 (default 20). |
| `--json` | Print the typed findings instead of the brief. |

**Target.** A cloud account or a cluster alone covers only what it names. Declare a target to rank an account, its cluster and the repositories that build it together:

```toml
[posture.target.aws-prod]
accounts = ["123456789012"]       # account, subscription or project ids or names, as Wiz reports them; for GuardDuty and Security Hub the 12-digit id
wiz_projects = ["Payments"]       # Wiz project ids or names; widens accounts
repos = ["github:acme/infra"]     # the infrastructure-as-code repositories
cluster = true                    # the cluster of the connected Kubernetes connector
criticality = "high"              # high | medium | low, where Wiz gives no business impact
```

Every key is optional, but a target must name at least one thing to cover. A bad entry in any `[posture.target.*]` table refuses the command and names the entry: it is never skipped, since a target that covered less than you wrote would show fewer risks than there are. Names match without regard to case; one that fits two names only by case is refused.

**Lanes.** Each finding is in one: *runtime* (Wiz threat detections, [GuardDuty's threats](#aws-security-services-aws_security), and Kubernetes Deployments that run privileged or as root, share the host's network or process namespace, mount a host path or add `SYS_ADMIN`), *cloud* (every other open Wiz finding, and [what AWS Security Hub reports](#aws-security-services-aws_security)) and *infrastructure as code* (open Trivy misconfigurations in the target's repositories, which does not prove they are deployed). Dependency, code and secret findings stay in `nimbus security <repo>`.

**The score** is severity (10, 6, 3, 1, 0) × exploitability (2 for a detected threat, 1.5 for a toxic combination or a vulnerability with a known exploit, else 1) × blast radius (1 plus a tenth per service that depends on the affected one through `depends_on`, up to 2) × criticality (1.5, 1 or 0.7). A cloud resource or workload is tied to a service by its service tag or label. A factor that cannot be known counts as 1 and is printed as unknown.

**What is missing is said first.** Above the summary, the brief names each source that is off, not connected, paused, refused, failing or never synced, each AWS Region GuardDuty or Security Hub was not read whole in, a Wiz sync that stopped before the last open issue, findings with no account, workloads without checks, repositories the last Trivy scan did not read whole, and misconfigurations in a clone with no known repository (name it under `[security.project_repos]`). With any of those and no finding it says "Nothing found in what could be read", never "No open risks".

**Stated bounds.** Not run against a real Wiz tenant. One cluster, Deployments only. No identity over-permissions and no attack paths. **Local socket only**, with every restriction of `nimbus security`: not on HTTP, ChatOps, MCP or the desktop allowlist, refused over LAN, served only to a `cli` or `ui` connection, rewritten by a local model only.

## AWS security services (`[aws_security]`)

Nimbus can read two of AWS's own security services: Amazon GuardDuty, which finds threats, and AWS Security Hub, which finds failed checks and vulnerabilities. **It only reads.** It uses the stored `aws` credential and the `aws` command, and needs no Vault key of its own.

**Off by default, each by itself:**

```toml
[aws_security]
guardduty = true
security_hub = true
regions = ["eu-west-1", "us-east-1"]
```

| Key | Default | Meaning |
| --- | --- | --- |
| `guardduty` | `false` | Read GuardDuty. Turning it on needs a gateway restart. After you turn it off the next run stops, and the reports say that the source is off. At the gateway's next start the open threats are closed as no longer watched; turned on again, Nimbus reads everything open afresh. |
| `security_hub` | `false` | Read Security Hub. Turning it on or off counts from the next start of the gateway; until then a run stops and the reports say that the source is off. When it is off, that start deletes the findings Nimbus had read, because nobody would notice any more that one was repaired. |
| `regions` | `[]` | The AWS Regions to read, at most ten, for both. Empty: the Region stored with the credential, else the one of the AWS profile. A change counts from the next run. A threat of a Region you take out is closed as no longer watched, and Security Hub's findings from there are deleted. |

A section with a mistake in it is refused whole, and `nimbus config explain aws_security` names the mistake. A mistake, like switching it off, pauses the connector at its next run: after you mend it, restart the gateway or run `nimbus connector resume guardduty` (or `securityhub`). A role pack cannot set it.

### GuardDuty

Every five minutes Nimbus reads the threats [Amazon GuardDuty](https://docs.aws.amazon.com/guardduty/latest/ug/what-is-guardduty.html) found in your account. `nimbus posture` ranks the open ones, and [`nimbus incident security`](./supply-chain.md#okta-and-firehydrant) starts from one of them: `nimbus incident security guardduty:<finding id>`.

**What the credential must be allowed to do:** `guardduty:ListDetectors`, `guardduty:ListFindings` and `guardduty:GetFindings`. GuardDuty itself must be switched on in each Region. In an administrator account it lists the threats of the member accounts too.

**What is stored of a threat:** its title, type, severity, times, account and Region, the resource it is about and that resource's `service` tag, up to 20 public addresses on the other side, and of the identity that was used the user or role name, the session name and the last four characters of the access key. The session name of a role is often a colleague's e-mail address; it is kept because it ties a threat to the sign-in events of Okta. GuardDuty's sample findings are left out. Like a Wiz finding, a threat is an item of the index, so `nimbus search`, and whoever else may search your index, can find it. Severity is GuardDuty's own: 9 and above is critical, 7 high, 4 medium, below that low.

**A severe threat opens an incident record by itself**, with a notice on your computer: [`nimbus incident list --source guardduty`](./on-call.md#security-threats). `[incident] guardduty_severities` says which severities do.

**When a threat is closed:** when you archive it in GuardDuty, when GuardDuty no longer has it (it deletes a finding after 90 days), or when nobody watches it any more: its Region is no longer in the settings, GuardDuty is off in `nimbus.toml` (from the gateway's next start) or no longer admitted by the team policy, GuardDuty was switched off there, or the credential now belongs to another account. A missing answer never closes one.

**What could not be read is said first.** Above the summary a report names each Region that was not read whole, with the reason: not allowed, failed, GuardDuty is not switched on there, not read yet, last read more than two days ago, more open threats than one read takes, or findings Nimbus could not read.

**Stated bounds.** Of each Region the 1,000 most severe open threats are read, at first and once a day; in between only what changed. An archived threat is noticed at the next run with up to 100 open threats in a Region, later with more. One that is taken out of the archive again without any new activity is open here again within a day. A run begins no further Region after two minutes; the next run goes on there. In `nimbus posture` an account that Wiz does not name is known by its number only, and GuardDuty does not know Wiz projects; the report counts the threats it cannot place for that reason. Tried with the real `aws` program against a stand-in server; it has not been run against a real AWS account yet.

### Security Hub

Every hour Nimbus reads the open findings of [AWS Security Hub](https://docs.aws.amazon.com/securityhub/latest/userguide/what-is-securityhub.html) (Security Hub CSPM) that are rated medium, high or critical, of two sorts: **checks that failed** (for example a bucket that is open to everybody) and **vulnerabilities** (from Amazon Inspector and other products that report to it). `nimbus posture` ranks them among the cloud risks. `nimbus security` lists them under `## Unattributed`, because Security Hub names a resource and never a repository: each line says which resource, account and Region. A report about one repository, service or team only says how many there are.

**What the credential must be allowed to do:** `securityhub:GetFindings`. Security Hub must be switched on in each Region you name. In a Region that collects the findings of others, and in an administrator account, theirs are included.

**What is stored of a finding:** its title and up to 300 characters of the description, severity, times, account number and name, Region, the kind, id and name of the resource and its `service` tag, the control's id, the product that reported it, and of a vulnerability its CVE ids, one package with the installed and the fixed version, and whether an exploit is known. Notes, your own fields and the details of the resource are not stored. Like a Wiz finding, it is an item of the index, so whoever may search your index can find it.

**When a finding goes:** at the next run, when Security Hub no longer lists it as open (repaired, suppressed or resolved there). A Region that is not allowed, failed or was not reached keeps what Nimbus had. Three things delete findings that may still be open: Security Hub is switched off in a Region, the Region leaves the settings, or the Region has more open findings than one read takes, and then those that no longer fit. The reports say the first and the last of them.

**What could not be read is said first**, as for GuardDuty: not allowed, failed, Security Hub is not switched on there, not read yet, last read more than two days ago, findings Nimbus could not read, or more open findings than one read takes, and then down to which severity they were read whole.

**Stated bounds.** Of each Region at most 2,000 findings are read, critical ones first, then high, then medium, and within a severity those that changed last. Low and informational ones are not read, nor are threats that other products report to Security Hub: GuardDuty is read directly. Security Hub's sample findings are left out. A check that several standards ask for is listed once per resource. A finding that Wiz reports too is listed twice, because their rules have no name in common. There is no link to the AWS console. `[security.project_repos]` cannot give a finding of Security Hub a repository. "Open N days" counts from the day Nimbus first saw it. A run begins no further Region after ten minutes; the next run goes on there. The newer Security Hub with its own finding format is not read. Tried with the real `aws` program against a stand-in server; it has not been run against a real AWS account yet.

## `nimbus security triage`

Triage one finding **in its scanner**: Semgrep, SonarQube (a `VULNERABILITY` issue or a security hotspot) or GitGuardian. The gateway reads the finding's current state from the vendor, shows it in the approval prompt, and sends the change only when you approve at that prompt.

```bash
nimbus security triage semgrep:123 suppress --reason false_positive --note "not reachable from input"
nimbus security triage sonarqube:AYx-1 suppress --reason accepted
nimbus security triage sonarqube:AYh-9 review --resolution safe
nimbus security triage gitguardian:4711 resolve --revoked yes
nimbus security triage semgrep:123 reopen         # undo: a second triage, approved the same way
```

**`<finding>`** is an item id from the brief (the last field of a `## Top findings` line, or `itemIds` in `--json`), the same id as `item:<id>`, or a `groupKey` from `--json`. An item id is found whatever the finding's status, so a suppressed or resolved finding can be reopened. A group key must name exactly one finding that can be triaged; otherwise the command is refused and lists the members' ids. The brief prints ids and keys without control or format characters; that printed form still names the finding, and when it fits more than one id or key the command is refused and lists them all. A Snyk, Wiz, GuardDuty, Trivy or GitHub finding, and a SonarQube `BUG` or `CODE_SMELL` issue, cannot be triaged.

**Verbs.**

| Scanner | `suppress` | `review` | `resolve` | `reopen` |
|---|---|---|---|---|
| Semgrep | `ignored`; `--reason` optional: `acceptable_risk`, `false_positive`, `no_time`, `no_triage_reason`, `duplicate` | `reviewing` | `fixing` | `reopened` |
| SonarQube issue | `--reason false_positive` (false positive) or `--reason accepted` (accept); required | refused | refused | `reopen` |
| SonarQube hotspot | reviewed, `SAFE` | reviewed, `--resolution safe\|fixed\|acknowledged` (required) | reviewed, `FIXED` | `TO_REVIEW` |
| GitGuardian | ignored; `--reason` required: `test_credential`, `false_positive`, `low_risk`, `invalid` | refused | resolved; `--revoked yes\|no` required | `TRIGGERED` |

A flag a verb does not take is refused, not ignored. `--note <text>` is posted to the scanner with the change (Semgrep's note, SonarQube's comment, GitGuardian's note) exactly as written. An empty note, or one longer than the scanner takes (Semgrep 3000, SonarQube 1000, GitGuardian 10000 characters), is refused; it is never cut. Every refusal happens before any request to the scanner. `--json` prints the gateway's reply: `{ outcome, finding, actionType, reason?, partial? }`, where `outcome` is `executed`, `rejected` or `refused`.

**Approval.** The command needs an interactive terminal on stdin and stdout and checks before it connects (exit 2 without one). `--yes`, `-y` and `--script-consent-source` are usage errors (exit 2), and the gateway turns any answer that did not come from a person into a decline. No delegate can approve a triage. An owner's own [standing approval rule](./coding-agents.md#nimbus-approve) can still approve one of these writes inside an owner workflow, as for every other connector write; only the outside-agent door never offers them. Exit 0 when the change was sent, 1 when it was declined, refused or failed.

**Output.** `Done: <action type> on <item id>.` A GitGuardian status change whose note failed to post prints `The status changed, but the note was not posted (failed: <status>).` (the status change is not undone). The brief shows the new status after the scanner's next sync; nothing in the local index is rewritten.

**Stated bounds.** The before-state read is a request to the scanner before the prompt (with its own egress row); no write is sent before your yes. SonarQube hotspots are read and changed only with a **user token**: SonarQube Cloud refuses scoped organization tokens on `api/hotspots`, which it has deprecated since 16 June 2026, and SonarQube Server before 10.2 is not read for hotspots. `--resolution acknowledged` is refused on SonarQube Cloud (`sonarcloud.io`, `sonarqube.us`, `sonarqube.au`). A SonarQube issue already fixed or closed is refused before the prompt (`outcome: "refused"`, with no prompt shown), because no transition could put it back. A Semgrep finding indexed before this release carries no finding id: re-sync the Semgrep deployment first. A Semgrep finding open on several branches is one item; a triage changes the one finding the prompt names, and the brief shows the item open until every twin is triaged. a SonarQube Server too old to offer the issue `accept` transition refuses it (`suppress --reason accepted`, or the undo of a won't-fix issue); there the call fails with a tool error (`ERR_SECURITY_TRIAGE_FAILED`) and writes nothing. GitGuardian's triage needs an API key with the `incidents:write` scope. The gateway serves `security.triage` only to a connection that declared `cli` or `ui`; it is refused over LAN, on a demo gateway, and is not on the desktop allowlist, HTTP or the MCP server.

## `nimbus security scan`

Local credential-hygiene scan over already-indexed content.

```bash
nimbus security scan                       # pretty table
nimbus security scan --json                # frozen JSON envelope (machine-readable)
nimbus security scan --service filesystem  # scope to one connector
nimbus security scan --fail-on-finding     # exit 1 if any non-muted finding remains (CI)
nimbus security scan --extended            # also run the low-confidence pattern tier
```

**Flags.** `--service <name>` scopes the scan to one connector. `--fail-on-finding`
makes the command exit `1` when any non-muted finding remains (for CI gates).
`--extended` additionally runs the low-confidence pattern tier
(`[security].extended_patterns`) — combine it with `--fail-on-finding` only with a
well-maintained `[[security.allowlist]]`, or CI will flag false positives.

**Cancelled scans.** A scan cancelled from the connection that started it (the VS Code
extension can) reports only the items it reached, says so, and exits `2` — never `0`,
with or without `--fail-on-finding`. Only one scan runs at a time; a second is refused
with `ERR_SECURITY_SCAN_RUNNING`.

**Muting false positives.** Each finding prints a `fingerprint`; add it under
`[[security.allowlist]]` in `nimbus.toml` to mute it on future scans.

**Blame attribution.** For findings in git-tracked source files, the scan reports
the commit, author, and date that introduced the line — read from the local index
(no `git` call at scan time). If a finding shows no attribution, run
`nimbus connector sync filesystem` to populate the blame data, then re-scan.

**What it does.** Iterates every `item` row from connectors at `summary` or
`full` depth, applies a curated set of high-precision regex patterns
against `body_preview`, and reports likely secrets along with their
connector, item id, and modification time. **Read-only** — the scan never
fetches new content, never invokes a connector, never writes anything
beyond a single summary audit row. Connectors at `metadata_only` depth
are skipped and listed in the response.

**Output safety.** The full secret value never appears in stdout, JSON,
logs, or any audit row. Findings show:

- `match_redacted` — first-4 + `****` + last-4 (e.g. `AKIA****MPLE`).
- `context_snippet` — ±40 chars around the match, secret middle replaced
  with the literal string `[REDACTED]`.

**Posture.** CLI-only — not exposed to the Tauri renderer (not in
`ALLOWED_METHODS`), not callable over LAN (in `FORBIDDEN_OVER_LAN` as
exfiltration-class), not on the HTTP API.

**Exit codes.** `0` on completion (with or without findings); `1` on
usage error or gateway-not-running; `2` on IPC failure / malformed
response.

## `nimbus.toml` `[security]` keys

| Key | Default | Meaning |
| --- | --- | --- |
| `extended_patterns` | `false` | Run the low-confidence pattern tier in `nimbus security scan`. |
| `[[security.allowlist]]` | none | Each entry's `fingerprint` mutes one scan finding. |
| `[security.project_repos]` | none | Maps a scanner project to its repo. |

`[security.project_repos]` is read by `nimbus security <target>` on every call. It attributes a scanner
project to a repo for findings whose scanner reports none, so those findings are ranked, counted and
scoped under that repo instead of landing in `## Unattributed`:

```toml
[security.project_repos]
"snyk:6f1c0b52-0000-4000-8000-000000000000" = "github:acme/payments"
"semgrep:acme/payments" = "github:acme/payments"
```

The key is `<source>:<id>` with the id form each scanner gives: `snyk:<project id>`,
`sonarqube:<project key>`, `semgrep:<repository name>`, `wiz:<first project id of the issue>` and
`trivy:<repository path>` (the absolute path as discovered, for a checkout with no forge remote). The
value is a `github`, `gitlab` or `bitbucket` repo URN, `<forge>:<owner>/<repo>`. An entry is refused,
reported on stderr (the refused value printed with any control or invisible character escaped) and
skipped, when its value has a provider other than those three, an owner but no repo, more than owner/repo on `github` or `bitbucket`, a `-` segment on `gitlab` (the `/-/` separator), a `.git` suffix, a
trailing slash, an empty segment, whitespace, or a control or invisible format character; the rest of
`[security]` still loads.

## Trivy (`[trivy]`)

A local, sandboxed [Trivy](https://trivy.dev) scan of the git repositories under your filesystem roots:
dependency vulnerabilities (lockfiles and manifests) and IaC misconfigurations (Terraform and the other
types Trivy's embedded checks cover). Its findings are indexed as `trivy` / `finding` items and appear in
`nimbus security <target>` beside the cloud scanners'; a Trivy and a Snyk report of the same CVE in the
same package and repository are one finding naming both. It needs no credential and no Vault key.

**Off by default.** It runs a binary you installed, on a schedule, so nothing registers until you
switch it on:

```toml
[trivy]
enabled = true                 # default false
# binary = "/opt/trivy/trivy"  # absolute path; default: `trivy` on PATH
# offline = false              # true: never download the vulnerability database
# timeout_seconds = 600        # one repository's scan, 30 to 3600
```

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Register the `trivy` connector (never in a demo root). |
| `binary` | `trivy` on `PATH` | An absolute path to the Trivy binary, as a `"..."` or a `'...'` (literal) TOML string. |
| `offline` | `false` | Never download the vulnerability database; scan with the one in the cache. |
| `timeout_seconds` | `600` | The bound on one repository's scan, a whole number from 30 to 3600. |

A bad value (a relative or malformed `binary`, a timeout out of range, a non-boolean) falls back to the
default and the reason is reported. **Org policy.** A signed `[policy.connectors] allow` list governs
Trivy like any connector (it downloads from its registries): a list that does not name `trivy` keeps it
unregistered, read at gateway start. The connector syncs every 24 hours (`nimbus connector set-interval trivy …`
changes that) and `nimbus connector sync trivy` runs it now. `nimbus connector status trivy` shows why it
cannot run: Trivy is disabled, the binary is not found, the sandbox cannot confine the scan, the sandbox
cannot confine the download while `offline = false`, or (offline) the database is missing.

**After fixing what status names.** A run that finds one of those reasons pauses the connector with it.
Once you have fixed it (installed Trivy, placed a database), run `nimbus connector resume trivy`, and the
next run checks again (it pauses again, with the new reason, if something is still missing). A gateway
restart also lifts such a pause; a pause you made with `nimbus connector pause trivy` stays until you
resume it. **Changing `enabled` needs a gateway restart:** the connector is registered at start, so
`enabled = true` takes effect at the next start, and `enabled = false` while the gateway runs only pauses
it ("Trivy is disabled") until then.

**What is scanned.** The roots are your `[[filesystem.roots]]` plus the registered roots, read again at
every pass. A root that holds `.git` is one repository and nothing below it is walked; otherwise the
walk goes three levels down, never follows a symlink or junction, skips `node_modules`, `.git`,
`vendor`, `dist`, `build` and the root's `exclude` names, does not descend into a repository, and lists
at most 5,000 directories per root. The repositories found are sorted and capped at 50 per root and 200
in all; a cap that cuts the list is reported as the pass's truncation. Each repository's forge comes
from its `origin` remote, else its only remote (two remotes and no `origin` give none); git is confined
to the repository. Only the derived `<forge>:<owner>/<repo>` (GitHub, GitLab, Bitbucket) is stored: the
remote URL, which can carry a token, never is. A repository with no forge remote is listed under
`## Unattributed`, or mapped with `[security.project_repos]` as `trivy:<path>`.

**The database.** Trivy needs its vulnerability database (about 2 GB). The gateway keeps it in a cache
beside the sandbox directory, never under the data directory: `%LOCALAPPDATA%\Nimbus\trivy-cache`
(Windows), `~/Library/Caches/Nimbus/trivy-cache` (macOS), `${XDG_CACHE_HOME:-~/.cache}/nimbus/trivy-cache`
(Linux), holding `db/metadata.json` and `db/trivy.db`. With `offline = false` it is downloaded only when
due (missing, unreadable, or past its `NextUpdate`), from `mirror.gcr.io`, and when that download exits with an error,
once more from `ghcr.io/aquasecurity/trivy-db:2`. Each attempt writes one egress row before it starts
(`sync`, destination `trivy`, method `trivy.db.download`), so a retry is two rows; a database that is not
due writes none, and the scan never touches the network. A download needs about 4 GB free on the cache's
disk (measured where the cache really is, through a link), and is refused with the reason (no row) when
there is less. The download is written beside the cache (in `trivy-runs`) and then moved into it, so the
two must be on one volume: a `trivy-cache` linked to another disk is refused before the download, with the
reason and no row. A failed download keeps the old database and the pass scans with it, logging that it
is stale.

**Offline.** Set `offline = true` and place a database: run Trivy once on a connected machine
(`trivy fs --download-db-only --cache-dir <dir>`) and copy `<dir>/db` to the cache's `db/`, or run the
connector once with `offline = false`. With no database the pass stops with "Trivy's vulnerability
database is missing; set [trivy] offline = false once, or place one in <path>" and nothing runs. A
database that contains a link or a hard-linked file is refused.

**Sandbox, per OS.** Both children run with no write access but their own empty working directory. The
scan has no network on every OS. The download's network is limited to the four registry hosts by host
on Linux with the sandbox helper; macOS limits it by port only; Windows grants all or nothing. Where the
sandbox cannot confine the download, set `offline = true` and place a database. The scan and the download
read the Trivy binary through a grant on Linux and macOS; on Windows the binary gets no grant (as for the
`iac` connector's CLIs: a grant under `C:\Program Files` fails in the sandbox helper, and the program
starts without one). On Windows each scan grants read on the repository's whole tree (dependency folders
such as `node_modules` included) and releases it when the scan ends, which can be slow on a large tree;
a crash in between leaves that one run's grant behind (see [`sandbox.md`](../sandbox.md)).

**Tested so far.** The connector has been run against a real Trivy (0.77.0) on Linux only. On Windows
and macOS it is covered by tests with a stand-in for Trivy; the real binary has not yet been run there.

**When findings are removed.** A repository's findings are replaced by its next clean report, so a fixed
vulnerability disappears. A scan that fails, times out, writes a report over 64 MiB, a report that does
not parse, one with malformed entries, or one over 5,000 findings removes nothing for that repository.
Findings of a repository that is no longer found are removed only when the pass finished, the config
and registered roots were read without error, at least one root resolved, no cap cut the list, every
configured and registered root exists (an unmounted disk keeps its findings), and no directory failed
to list; a root that exists but yields no repository (an empty mount point) keeps the findings under
it.

**Removing.** `nimbus connector remove trivy` first stops a pass that is running (its Trivy child is
killed and the pass writes nothing), then removes every Trivy item and finding. It keeps the database
cache (about 2 GB, in `trivy-cache`, above); delete that folder yourself if you do not want it. The
connector is unregistered until the gateway restarts; at the next start it registers again while
`enabled = true`, so set `enabled = false` to keep it off. Until then `nimbus connector status trivy` and
`nimbus connector remove trivy` answer `Unknown connector: trivy`, because nothing is registered.

**Stated bounds.** Built `.jar` files are not scanned; `pom.xml` and lockfiles are. OS
packages have no package ecosystem, so they never merge with another scanner's report. Secrets,
licenses, and Trivy's messages, descriptions and code excerpts are never read. A finding is open while
the last scan reports it; Trivy has no suppressed state here. Trivy's container image, SBOM and license
scans are not run.

## `nimbus guard`

The customer-data guard's fingerprint index (Phase 12 Wave 5, slice 1). The gateway keeps salted BLAKE3 fingerprints of the customer data it finds in the index (emails, phone numbers, names and, winnowed to about two in five, runs of eight words, so a copied passage of 11 or more words is caught unless all of its stored runs are common phrases, and a shorter one only sometimes; from customer-service items such as Zendesk, Intercom, Salesforce, HubSpot, Pipedrive and Stripe, and from mail and chat whose sender is outside your own domains, set by your git email's domain and `[guard] own_domains`, and is not one of your own addresses), never the values. Since slice 2 (2026-12-22) agents get stand-ins in place of customer identifiers (below), and since slice 3 (2026-12-22) a git pre-commit hook blocks a commit that adds customer data (below); nothing yet blocks a send. Owner-only: refused to the MCP, HTTP, ChatOps and LAN doors.

```bash
nimbus guard status            # counts only: never a value
nimbus guard status --json
nimbus guard rebuild           # re-fingerprint every item and wait for it to finish
```

`status` prints when the fingerprints were built, how many customer items have fingerprints and the fingerprints per kind (email, phone, name, text), both as of the last completed rebuild, then your own domains and the active reveals. It says `out of date` when they were never built, were marked stale, or a rebuild is still running or was stopped before it finished (its cursor is kept); run `nimbus guard rebuild` unless one is running (a second one is refused while it is). The gateway rebuilds them at start (up to 20 s before it accepts a connection, then in the background; a restart resumes) when they were never built, are out of date, or were made under another salt or fingerprint version. `nimbus guard rebuild` walks every item again and rewrites each in place, so the old fingerprints stay until each item's new ones replace them; the fingerprints are wiped first only after a salt or fingerprint-version change, when no build ever completed, or when a stopped rebuild left a cursor from another salt or version; if it stops early (cancelled or the gateway stopped), run it again (it starts over) or restart the gateway (it resumes). When Gmail sync learns your address, the mail you sent from it is re-fingerprinted on its own; a later change to a person (a merge, an email learned) changes fingerprints only on `nimbus guard rebuild`.

Agents (MCP clients, any connection that is not the owner's CLI, desktop or editor) get stand-ins such as `<customer-email-1>` in place of customer identifiers (I67). To let them see one item's email, phone and name for a while (wherever those values appear, other records included):

```bash
nimbus guard reveal zendesk:12345              # for 1 hour
nimbus guard reveal zendesk:12345 --for 30m    # 30m, 1h, 24h, or a number of minutes; at most 24h
nimbus guard reveal --list [--json]            # active reveals and when each ends (local time)
nimbus guard reveal --revoke zendesk:12345     # end one now; no approval needed
```

`reveal` asks you, at this terminal, to type `reveal to agents` (the prompt shows how long and until when); only a person's answer counts (there is no `--yes`, a script or delegate cannot approve it, and with no interactive terminal it says so, exits 2 and sends nothing). An unknown item id is refused before you are asked. The approval is audited (`guard.reveal`); revoking an active reveal is audited too (`guard.revealRevoke`); a reveal that already ended is reported as `No active reveal`. A bad `--for` prints usage and exits 2; a decline, an unanswered prompt, or an approval that comes after the reveal would already have ended (`the reveal's time ran out before it was approved`) exits 1. A reveal shows the item's values in every record that holds them, so an agent also learns which other records share them. While the fingerprints are out of date, a reveal exempts nothing: it is recorded, and the command says it takes effect once the rebuild finishes.

While the fingerprints are out of date (never built, stale, a rebuild running or stopped, another salt), agents get more stand-ins, not fewer: every email and phone number (a digit run inside an id such as `zendesk:123456789` stays, and so do an IP address, a decimal such as a Slack `ts`, and a bare 13-digit epoch time in milliseconds between 2001 and 2100; a phone written exactly like one of those shows, but a bare 10-digit number such as `2125550100` is always masked), and every value that is wholly a two- or three-word capitalized name, except your own addresses. A stand-in cannot be mapped back (they are numbered per reply), so an agent or the model that sends one back is refused with `` contains a hidden customer value; ask the owner to run `nimbus guard reveal <item-id>`, then read the record again ``: a proposal through the agent door, a model write or an agent's call to a server you registered (`mcp_*`); a standing rule never approves a write carrying one, so it waits for you. Reveal the record and let the agent read it again. An agent that runs `nimbus` in a shell talks to the gateway as your CLI and gets the real values; the agent kits tell it never to run `nimbus search`, `ask`, `query`, `people`, `data export`, `guard reveal`, `guard allow`, `guard show` or `guard uninstall` ([Agent kits](./coding-agents.md#nimbus-agent)), which reduces accidents only. A fingerprint failure while indexing marks the guard stale and starts a background rebuild (at most once every 5 minutes), so agents are not left fully masked until the next restart.

**The commit hook (slice 3).** One repository at a time:

```bash
nimbus guard install [--repo <path>]       # add the pre-commit hook (the current directory by default)
nimbus guard uninstall [--repo <path>]     # remove it and put back the hook it replaced
nimbus guard check-staged [--repo <path>] [--commit]  # the hook runs it with --commit; without, a dry run
nimbus guard allow [--repo <path>]         # let the next commit through for the records it was blocked for
nimbus guard show <item-id>                # the service, type and title of a record a block names
```

`install` writes `pre-commit` in the repository's hooks dir (`git rev-parse --git-path hooks`; for a linked worktree that is the main repository's, shared by every worktree). The hook is a POSIX `sh` script (LF line endings, mode 755) whose second line marks it as Nimbus's, so a second `install` changes nothing. An existing `pre-commit` is renamed `pre-commit.nimbus-chained` and run before the check, so what it stages is checked too and its failure stops the commit (install refuses when that name is already taken). When `core.hooksPath` points outside the repository's git dir (husky, a `.githooks` folder, a shared dir), the hooks are someone else's to manage: install changes nothing, exits 1 and prints `add this as the last line of <dir>/pre-commit: nimbus guard check-staged --commit || exit 1`. `uninstall` removes only a hook that carries the mark (it refuses any other, exit 1) and renames `pre-commit.nimbus-chained` back.

`check-staged` reads `git diff --cached -U0 --text` and takes the added lines only, so a commit that only deletes customer data passes. A `.gitattributes` rule that marks a file binary (`-diff`, `binary`) does not hide its text; a real binary (a NUL byte in the first 8000 bytes of its staged blob, git's own test) is left out of the diff, so a large staged asset is never read whole, and a file whose added text holds a NUL byte is treated as binary and skipped. A deleted file's old text is not read. File names are read as git writes them (quoted names, a space) and checked against `git diff --name-only -z`; a diff it cannot read blocks. A line longer than 32 KiB goes as pieces that overlap by 1024 characters, so a value of up to 1024 characters across a cut is still seen. During a merge (`MERGE_HEAD` present) only lines added against every parent count, so the other branch's history is not flagged but a conflict resolution is. With nothing added it passes without the gateway. Otherwise it sends the lines to the gateway in chunks (at most 5000 lines and 256 KiB each as sent, file paths and JSON included, under one check id; a chunk is cut where a file or a run of lines ends, or else its last lines are sent again) and blocks (exit 1) when any line holds a fingerprinted customer email, phone, name or an 8-word run of copied text, printing one line per match (at most 200, then `... and N more`) and never the value:

```text
tests/fixtures/users.json:12 email from zendesk record zendesk:12345
Blocked: staged changes contain customer data. To commit anyway, run in your own terminal: nimbus guard allow
```

The hook runs it with `--commit`, which ends the check once the lines are sent (`guard.consumeAllow`, also for a clean commit, which spends nothing) and is what uses up an allowance. Without `--commit` it is a dry run: it prints the same matches, then `Dry run: staged changes contain customer data; nothing was ended or spent. git commit runs the real check (nimbus guard check-staged --commit).` and exits 1, and never spends an allowance; after `allow`, commit rather than running `check-staged --commit` yourself, which would use the allowance up (ruling R14; the hook text adds `--commit` to the plan's).

It fails closed: with the gateway stopped it prints `Nimbus gateway is not running; start it with nimbus start, or skip this check with git commit --no-verify` and exits 1; while the fingerprints are out of date it prints `` Blocked: the customer-data guard is rebuilding; try again when `nimbus guard status` shows it built, or skip this check with git commit --no-verify ``; any other error, an unexpected reply or a git failure also blocks. With no `nimbus` on the hook's PATH the hook says so and names `--no-verify`. `git commit --no-verify` always skips the hook; that is git's, not Nimbus's, and it is not audited. The hook guards against accidents, not against an agent set on getting past it (ruling R8): the agent kits deny `nimbus guard uninstall`, but an agent with a raw shell can still use `--no-verify` or delete `.git/hooks/pre-commit`. git runs no `pre-commit` for `git cherry-pick`, `git revert`, `git rebase` (including `git rebase --continue` after a conflict) or a merge without conflicts (checked on git 2.52), so those commits are not checked; a conflicted merge or cherry-pick finished with `git commit` is. Submodule contents are not checked (only the `Subproject commit` line).

`allow` asks you, at this terminal, to type `allow this commit`; the prompt names the repository and lists every record of the repository's latest blocked commit (`<item-id> (<service>)`). Only a person's answer counts (no `--yes`; with no interactive terminal it says so, exits 2 and sends nothing). An approval lets the next commit of that repository through within 10 minutes, once, and only when every match in it is one of the records you approved: a commit with a new match is blocked again and needs a new `allow` (the allowance is kept). A clean commit does not use it up. More than 200 records is refused (`too many records to review; split the commit`) before you are asked, and the refusal is audited (`guard.allow`, rejected); and with no blocked commit since the gateway started it says to commit first. Approvals and each use are audited (`guard.allow`, `guard.allow.used`). Checks and blocked sets live in the gateway's memory: after a restart, commit again before `allow`. `show` is an owner read and prints the record unmasked (control characters shown as `?`); the agent kits deny it, `allow`, `reveal` and `uninstall` to agents.

Configure which domains count as yours in `nimbus.toml`:

```toml
[guard]
own_domains = ["acme.io", "acme.dev"]
```

`own_domains` lists whole domains whose mail is yours. A public webmail domain (gmail.com, outlook.com and the rest of the list) is never accepted. Your git email's domain is added automatically unless it is a public webmail domain; the Gmail profile address is recorded as one address. Outlook sync records no own address, so an Outlook-only owner on their own domain (a work or custom domain) should set `own_domains`. An owner whose only mailbox is a personal Outlook address (outlook.com, hotmail.com, live.com) cannot name that domain, and slice 1 has no way to name a single own address: their own Outlook mail stays marked as a customer's (over-marking, not a leak). `own_domains = []` names none. An edit applies at the next gateway start; the start does not re-fingerprint the mail already indexed, so run `nimbus guard rebuild` after it.

### Mail that sends customer data to someone else

A mail send or draft that goes through Nimbus (Gmail, Outlook, Fastmail, IMAP, Proton Mail, iCloud Mail and the generic `email.send`) is checked before you are asked to approve it: every text in it. If it holds customer data the guard knows, and any recipient (Cc and Bcc included) is not in the record that data came from, the approval lists the records it came from (service and title, never the matched value), and you approve by typing `send customer data`. A standing rule or a delegate cannot approve it, so an unattended workflow stops there, and a chat channel that cannot take typed text refuses it.

A reply to a customer that quotes only their own records is an ordinary approval, and a plain recipient address alone never asks. A recipient Nimbus cannot read as an address is treated as not in any record, and a customer's address inside such a field, such as in a quoted name, asks too. While the fingerprints are out of date, or if the check fails, every such mail asks for the typed text and says it was not checked. The audit row records `guard_matches`: the count, or `unchecked`. Other mail is approved as before.

Not checked: sending an existing Gmail draft (Nimbus sees only its id; the draft was checked if Nimbus created it), attachments, paraphrased text, and mail sent outside Nimbus. A record that holds two customers' addresses may go to either without the typed text.

## `nimbus honeytoken`

```bash
nimbus honeytoken plant                       # a fake GitHub token and AWS key pair in ./.env.local
nimbus honeytoken plant --file <path> --kind github|aws|both
nimbus honeytoken list [--json]               # what is planted, where, and when it was last seen
nimbus honeytoken alerts [--all] [--json]     # where one was seen; --all includes acknowledged alerts
nimbus honeytoken ack <alert-id>              # end an alert (asks you; needs a terminal)
nimbus honeytoken remove <id>                 # forget one and take its lines out of the file
```

A honeytoken is a fake credential that nothing legitimate uses, so one that turns up anywhere means something read the file it was planted in. The lines are named `GITHUB_TOKEN_BACKUP`, `AWS_ACCESS_KEY_ID_BACKUP` and `AWS_SECRET_ACCESS_KEY_BACKUP`, so tools that load the file do not pick them up as your real credentials. The gateway makes the values and writes them; no command prints one, and the index holds only a keyed hash.

Planting is refused in a git repository unless git ignores the file, through a symbolic link, in a file over 1 MB, in a UTF-16 file, or where the file already sets one of the names. A new file is readable by you alone.

Nimbus refuses, with the value left out of every record, any of these that contain a planted value: an action, code to run, a computer-use step, a generated tool's request, a request to the gateway or its HTTP API, a prompt or text for a remote model, a chat post, a share, a paired machine's request, a program's environment, and a commit checked by the [guard's hook](#nimbus-guard) (`nimbus guard allow` does not cover it). The refusal does not say why, so an agent does not learn that the value is a fake. It takes the value out of log lines and out of what it sends to agents and paired machines, and out of items synced from a cloud service before they are stored. Each sighting except the ones only taken out of an answer writes a `honeytoken.hit` audit row and an alert, with at most one desktop notification per planted credential in ten minutes. Open alerts come first in `nimbus status` and the morning briefing, and `nimbus doctor` warns, until you acknowledge them. If you do not know what used it, run [`nimbus panic`](#nimbus-panic).

**What it does not see:** anything that does not pass through Nimbus. A credential that is copied and used elsewhere is not seen, unless it later shows up in something Nimbus indexes. A value that was split, or encoded in another way than percent-encoding or JSON escapes, is not recognised; nor is an AWS secret joined to other letters or digits. The arguments and input of a program Nimbus starts are checked only where the list above covers them. Text that a connector's depth setting leaves out of the index is not searched.

If the Vault loses the key the hashes were made with, detection is off: `nimbus status` and `nimbus doctor` say so, and planting is refused until the old ones are removed. `nimbus honeytoken remove` then leaves the file alone and names the lines to delete by hand, because a fake can no longer be told from a value you put there.

## `nimbus panic`

The emergency revoke, for when you think someone copied data off this machine. One gateway operation closes every door Nimbus controls, in a fixed order, and audits each step. It assumes the worst; it does not try to work out what was taken.

```bash
nimbus panic --plan                     # the panic card: what a run would close, changes nothing
nimbus panic --plan --out card.txt      # write the card to a file (refuses an existing file)
nimbus panic                            # asks you to type `panic`, then runs
nimbus panic --yes --json               # scripts: no question, the result as JSON
```

**Options:**

| Flag | Description |
|---|---|
| `--plan` | Print the panic card (`panic.plan`) and change nothing. Writes no audit row. |
| `--out <file>` | With `--plan` only: write the card to `<file>`. An existing file is refused (exit 2) unless `--force`. |
| `--force` | With `--out` only: replace an existing file. |
| `--json` | Print the card or the run result as JSON. Questions then go to stderr. |
| `--yes`, `-y` | Do not ask for the typed confirmation. Required without a terminal. |

**The steps, in order:** (1) `lan_stop`: stop the LAN listener (live sessions are closed) and mDNS discovery, close the calls this gateway has open to peers, and latch them so nothing in this gateway process starts them again; (2) `chatops_stop`: stop ChatOps, latch it (from then on every outbound ChatOps post, approval card and modal is refused with `panic_latched`, a reply that was still being prepared included), and rotate `chatops.channel.salt`; (3) `http_bearers`: delete `http_api.deployment_token` (the HTTP write surface, the admin console, metrics and `PUT /v1/admin/policy` share it), every web-clipper and agent token, and the SCIM bearer `identity.scim.bearer`, and shut a web-clipper pairing window that is open (no token can be minted after this step); (4) `delegations`: revoke every approval delegation; (5) `federation_grants`: revoke every namespace grant and every team-vault grant, read from the grant tables, so a grant of a peer that is no longer paired is revoked too; (6) `lan_pairings`: remove every LAN pairing; (7) `identity_key`: rotate `federation.identity_secret` (the new key is used from the next gateway start); (8) `signing_keys`: rotate the share, generated-tool and org-policy anchor signing keys. The anchor pair is always rotated when one is stored, but it is counted and reported (the `nimbus policy freeze` note and restore line) only when this machine governs itself, that is, its pinned anchor key is its own; otherwise the anchor part is `nothing_to_do` with count 0, on the card and in the run alike. A failing step does not stop the later ones.

**Output.** A table of each step's outcome (`done`, `nothing_to_do` or `failed`) and count, then the **rotation list**: every connector, OAuth, generated-tool and Team-Vault credential this machine holds, as service, credential kind and where to rotate it (a provider page where a verified one is known, else "the provider's token or app settings"). Panic cannot rotate those at the provider; you do. Then the restore steps (re-pair the clipper with `nimbus clip pair`, set a new token with `nimbus vault set http_api.deployment_token`, `nimbus scim set-token`, re-pair peers, re-approve saved generated tools, and so on) and notes: this machine's OLD identity fingerprint (for `nimbus team revoke-peer` on your other machines: the key they still trust, not the one just rotated), the old share-key fingerprint to tell recipients about, and the peers to run [`nimbus team revoke-peer`](./team.md#nimbus-team-revoke-peer-fingerprintname---yes) on from another machine.

**The panic card** (`--plan`) lists the same per-step counts, the peers that hold a grant or a pairing (name and key fingerprint), this machine's own identity fingerprint (keep it: on another machine, `nimbus team revoke-peer <fingerprint>` revokes this one if it is lost) and the rotation list. It holds no secret, so it is safe to keep in a password manager or on paper. `--out` writes it owner-only (mode `0600` on macOS and Linux).

**Confirmation and the gateway.** Without `--yes` the run asks you to type `panic`. Without a terminal and without `--yes` it refuses (exit 2) and reads nothing. Panic is a gateway operation (only the gateway writes the Vault): if the gateway is not running, a terminal is asked "Start the gateway now? [y/N]"; without a terminal it prints how to start it and exits 1.

**Exit codes:** `0` every step done or had nothing to do; `1` a step failed (or the summary audit row could not be written), the confirmation word was wrong, the gateway is not running, or the gateway refused the call; `2` a usage error, an existing `--out` file without `--force`, or no terminal without `--yes`.

**Who can run it.** The local owner only: `panic.plan` and `panic.run` are served to a `cli` or `ui` connection (the desktop renderer cannot reach them: they are not on its allowlist), refused to an `editor` or undeclared connection, refused over LAN, not on HTTP, and not a model or agent tool. A demo-rooted gateway refuses `panic.run`.

**Stated bounds.** Panic cannot reach a copy of the Vault on another disk: it makes what was copied useless where the gateway controls it, and the rotation list is how the rest becomes useless. Peers keep trusting this machine's old identity until you run `nimbus team revoke-peer` on each. Rotating the share key does not stop already-sent shares from verifying (a share carries its own public key). A request of a peer that is waiting for a person here ends when `lan_stop` closes its connection (the question of a query or an audit export stays open, but nobody gets its answer); a tool or a command that is already running for a peer goes on to its end, and its result reaches nobody. The audit rows carry `hitl_status = not_required`: the typed confirmation is the CLI's, not an executor gate. The latch is in memory: the panic latch ends with the process; on the next start LAN and ChatOps come up from `nimbus.toml` — LAN admits no one (pairings were removed), ChatOps runs on the same bot credentials: rotate them at the provider or disable `[chatops]` before restarting. With ChatOps configured, the run's restore line says so instead of a bare restart.
