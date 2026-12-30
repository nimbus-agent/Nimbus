# Dependencies and access

Dependency updates and their risk, who signs what you ship, cloud permissions nobody uses, and the sources behind them. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## `nimbus deps update`

The twentieth built-in agent: what each **open Dependabot or Renovate PR** changes for you, and a risk score, from the local index plus at most five GitHub issue searches.

```bash
nimbus deps update                     # every open dependency-bot PR the index holds
nimbus deps update lodash              # only bumps of one package
nimbus deps update --service pay       # only PRs on a declared service's repositories
nimbus deps update --offline --json    # no upstream search; the typed brief
```

**Options:**

| Flag | Description |
|---|---|
| `<pkg>` | Only bumps of this package, compared per ecosystem with the same package-name normalisation the security findings use (a bump with no known ecosystem: case-insensitive name). |
| `--service <id>` | Only PRs on that declared service's repositories. An unknown or case-ambiguous id is refused before the brief starts. |
| `--offline` | Skip the upstream issue search; nothing leaves the machine. |
| `--json` | Print the typed brief instead of the Markdown. |

**What it reads.** The open bot PRs the GitHub sync stored (watched repositories and PRs you touched; `[github] watch_repos`), newest first, at most **25 PRs** per brief and **20 bumps** per PR, with `<pkg>` and `--service` applied before the cap. For each bump: (1) **your code that uses it**, from the `code_import` items under the local checkouts linked to the PR's repository (npm and Python only; with no linked checkout, every root is searched and the result is shown but not scored); (2) **what the bump fixes**, the open security findings on that repository at the old version that the new version fixes; (3) **what is known about the target version**, findings at the new version anywhere ("no finding is indexed" never means clean); (4) **your history**, past merged bumps of the same package, a revert (an indexed PR titled exactly `Revert "<title>"`), and an incident on an owning service within 7 days of a past merge (a window still open counts an incident found so far, but is never read as clear, and neither is any window of a service with an incident record that has no open time); (5) **CI** on the PR's head commit; (6) **open upstream issues** that mention the target version in the package's own GitHub repository.

**Output (Markdown):** `# Dependency updates · <scope>`, `## Verdict` (the highest-risk PR; the one section a model may rewrite, and only a local model), `## Pull requests` (per PR and bump, the six parts above), `## Verdict facts` (each PR's score and each factor's value and evidence) and `## Gaps`.

**The score.** Six factors, each known or unknown: the version jump, how many of your files import the package, incidents after past bumps, reverts, this PR's CI and the upstream issue count. The score is the weighted mean of the **known** factors, less 0.2 when the bump fixes an open finding, from 0 to 1. When the known factors weigh less than half, the score is `unknown`, never low. A PR's score is its highest bump's.

**The upstream search (invariant I66).** At most five calls per run, one per (repository, version), each a `github_issue_search` on the GitHub connector through a read-only executor that asks nobody, each written to the egress ledger before it is sent. A search runs only for a `source_repo_url` that is exactly `https://github.com/<owner>/<repo>`, is not one of your watched or indexed repositories, and only when your GitHub base is github.com (not GitHub Enterprise Server), for a plain version string. Only issue titles come back, shown as text with links rebuilt to `https://github.com/<owner>/<repo>/issues/<n>`; a search GitHub reports incomplete (it timed out) is a gap, and its count is not used. `--offline`, a demo gateway and a gateway without the reader make no call, and the brief says which.

**Stated bounds.** Python import names are not distribution names (`PIL` is not matched to `pillow`), and other ecosystems, Go included, have no import data. Each ecosystem counts only its own sources (`.py` files for pip, the other code files for npm). An over-long version (over 128 characters) is shown cut, ending in `…`, and never compared. Revert matching is by exact title and sees only indexed PRs. The incident link is service-level, not file-level. A version the comparator cannot read (a range, a SHA, an unknown ecosystem) is listed in `## Gaps`, never counted as fixed or not fixed. **Local socket only:** not on HTTP, ChatOps, MCP or the desktop allowlist, refused over LAN, not a fleet job, and the brief goes to the calling session alone. The gateway serves it only to a connection that declared `cli` or `ui`.

## `nimbus deps audit-history`

Your own history with one package (Phase 12 slice 8): per repository, every version the index has seen, how long each was in place, and the incidents that followed it. A plain read of the local index (IPC `deps.auditHistory`); no model, no network.

```bash
nimbus deps audit-history lodash                 # every repository that used lodash
nimbus deps audit-history lodash --service pay   # only a declared service's repositories
nimbus deps audit-history lodash --json          # the typed result
```

| Flag | Description |
|---|---|
| `<pkg>` | The package (1–214 characters), matched per ecosystem as `nimbus deps update` does. |
| `--service <id>` | Only that declared service's repositories; an unknown or case-ambiguous id is refused. |
| `--json` | Print the typed result instead of the Markdown. |

**Where versions come from.** Two sources, each labelled: **merged PR** (merged Dependabot and Renovate bump PRs: from → to and the merge time) and **local manifest** (a `package.json` dependency's `version`, recorded in `item_history` from this release on; the root is mapped to its repository, and a root linked to none is shown under its path). A version is in place from its arrival until the next arrival of the same source and manifest. A local entry that its root's latest sync did not write is shown as not seen at that sync, with the last sync that saw it: it was removed from the manifest, or the manifest was not read (unreadable or invalid JSON, a directory that could not be listed, the 80-manifest or depth-8 cap); the index cannot tell which. A root whose manifests now declare nothing keeps its last entries as current: a root's latest sync is read from the dependency entries that sync wrote, so a sync that writes none does not move it. **Incidents** use the `deps update` rule: an incident on a service that owns the repository, opened within 7 days after the arrival; an undated incident record makes the count unknown. At most 50 versions per repository and 20 repositories; the rest are counted. **Read caps:** one history reads at most 2000 merged bump PRs (newest merge first), 500 local manifest entries, 5000 of their history rows, and 200 entries whose index row is gone; the output says when the merged read or the local read was cut. A gone entry's root is resolved against at most 2000 known roots; past them it is shown as "a local root no longer indexed" with its root key instead of its path.

**Stated bounds** (printed with every history): a span is time in the merged branch or in the local manifest, never deploy time (no deploy record per package exists); local history starts with this release and is kept for `[index] history_retention_days` (default 180 days), so an older arrival shows as "arrived before the kept local history" and an entry whose index row is gone drops out once its history rows are pruned; the local source is npm only, on the branch checked out at each sync, and a version arrives when a sync first saw it; a change made outside a dependency-bot PR is seen only through the local manifest; incidents are service-level.

**Exposure.** `deps.auditHistory` is served only to a connection that declared an owner kind (`cli`, `ui`, `editor`; I63), refused over LAN, absent from the desktop renderer's allowlist, HTTP and MCP; a demo gateway serves it from the demo index.

## deps-watch (the morning briefing's `deps` section)

After each GitHub sync the gateway scores every **open dependency-bot PR it has not seen before** (or whose bumped versions changed, as when Renovate rebases) from the local index only: the `nimbus deps update` score without the upstream search, so that factor is unknown. It never makes a network call and never merges: static rule D53 keeps the deps-watch files off the network, the connectors and the chatops, egress, federation and share code. A PR whose score reaches `[deps] watch_threshold` (default `0.6`) appears in the next morning briefing's `deps` section: one row per PR with its link, score, the factors that drove the score, its owning teams (each owning service's catalogue owners; "no owning team" when there are none) and `nimbus deps update <package>` for the full brief. At most 10 PRs are listed, highest score first, then shown grouped by team; when more were alerted the section ends with "N more open bump PRs scored above the threshold". The section lists PRs evaluated since the last successful briefing (all still-open alerted PRs before the first one) and only while they are open; it is automatic (left out with no GitHub connector) and can be dropped with `[briefing] sections`. Routing to a team means the label in your briefing: the briefing never sends anything (D45).

**Stated bounds.** Each PR is scored once per set of bumped versions: an incident recorded later does not re-alert, and a threshold change applies to PRs scored after it. A PR first indexed already merged or closed is never scored. Every pass, the first included, considers only the newest 2000 open dependency-bot PRs the index holds (by last update); an open bump PR outside them is not evaluated until it is among them. The first pass on an install scores every selected PR; a pass after that scores at most 100, and the rest wait for the next sync; a first pass cut short by shutdown continues at 100 per pass. After a gap longer than the briefing-run retention, the section shows every still-open alerted PR again.

`[deps]` in `nimbus.toml`:

| Key | Default | Meaning |
|---|---|---|
| `watch_threshold` | `0.6` | The score (0–1) at or above which a newly seen bump PR is listed in the briefing. A value outside 0–1 or not a number falls back to the default and is reported. |

## `nimbus supply-chain`

The twenty-second built-in agent: **what changed since a repository's last release, and who vouches for what it ships**, from the local index only. List the repository under [`[supply_chain]`](#supply-chain-supply_chain) first; a daily read fills the index.

```bash
nimbus supply-chain acme/api              # a listed repository
nimbus supply-chain checkout              # a service, for its listed repositories (at most 5; the rest are named)
nimbus supply-chain api-linux-x64.tar.gz  # one file of the latest release, or sha256:<digest>
```

`--json` prints the typed findings instead of the brief. A target that means two things is refused, and the choices are named.

| Section | What it says |
|---|---|
| Dependency changes | Added, removed and changed packages since the latest release, run-time ones first, with a known vulnerability that came in. At most 40. |
| Release files | For each file: signed, attested by GitHub but not in the public log, no attestation, or failed and why. |
| Who built the dependencies | Per ecosystem, how many are attested, are not, were not sent, or were not asked about yet. First come upgrades to check: the package's repository changed, or the earlier version was attested and the new one is not. |
| Licenses | Packages against your `license_deny` or `license_allow`, and those that cannot be judged. Without a rule, only the most common ones. |
| Gaps | What could not be read and when it last was. |

**The license rule.** `MIT OR GPL-3.0` passes when either side does, `MIT AND GPL-3.0` only when both do. `GPL-2.0+` and `GPL-2.0-or-later` are the same, and a rule for `GPL-2.0` names both. An exception (`WITH`) counts for `license_allow` only when you list it. A license that is not stated, or is neither on the SPDX list nor in your rule, cannot be judged; it never passes silently. When the two license fields of a package differ, the worse result counts and both are shown.

**What is old is not shown as new.** After a new release, its files and changes read "not checked yet" until the next run. A repository GitHub gave no answer about for 48 hours is named above the summary, as is a sync that is paused, refused or has not started.

**Local socket only**, with every restriction of `nimbus security`: not on HTTP, ChatOps, MCP or the desktop allowlist, refused over LAN, served only to a `cli` or `ui` connection. No model, local or remote, ever sees it. Stated bounds: those of [the sync](#supply-chain-supply_chain), and "attested" says where a package was built, not that it is safe.

## Supply chain (`[supply_chain]`)

Once a day Nimbus reads what your repositories ship and who vouches for it: the latest release, what
changed in the dependencies since then, the package list, and the build provenance of the release files.
It uses the stored `github` token, needs no Vault key of its own, and works with github.com only: a token
for GitHub Enterprise Server is never sent to github.com, so nothing runs with one.

**Off by default.** Nothing registers until you list a repository:

```toml
[supply_chain]
repos = ["acme/api"]            # owner/name on github.com, at most 20
# registries = true             # default false; see below before you turn it on
# private_packages = ["@acme/*", "acme-*"]   # never sent to a registry
# license_deny = ["AGPL-3.0-*", "SSPL-1.0"]  # or license_allow, not both
```

| Key | Default | Meaning |
| --- | --- | --- |
| `repos` | `[]` | The repositories to read. The first one needs a gateway restart; after that the list is read at every run. A repository you take out loses what was stored about it. |
| `registries` | `false` | Ask npm and PyPI who built each dependency. This sends them package names and versions. |
| `private_packages` | `[]` | Package names never sent to a registry; `*` matches anything. |
| `license_deny` / `license_allow` | none | SPDX license ids for the rule [`nimbus supply-chain`](#nimbus-supply-chain) checks; `*` at the end is a prefix. Set one of the two. |

**Before you set `registries = true`:** GitHub's data does not say which registry a package comes from. So a
private package without a scope, and any private PyPI package, **is sent** to npm or PyPI unless
`private_packages` lists it. An npm scope equal to the owner of a listed repository is never sent, nor is a
package whose address names another registry. Each run writes one egress row per registry before the first
name goes there (`sync`, destination `npm_registry` or `pypi`, method `supply_chain.evidence`).

A section with a mistake in it is refused whole: nothing runs, and `nimbus config explain supply_chain`
names the mistake. A role pack cannot set it.

**What "signed" means here.** The signature is checked on this machine, offline, against the Sigstore roots
built into Nimbus. A release file is signed only when the signature is good, names that exact file, comes
from a GitHub workflow of the repository you listed, and is in the public Rekor log. Attestations of private
repositories come from GitHub's own Sigstore instance, which has no public log: they are kept as verified,
never as signed.

**What it does not cover.** Only attestations that GitHub, npm or PyPI hand over are read; Rekor is not
searched by hash. Only npm and PyPI are asked about dependencies, at most 200 versions a run and each again
after 30 days. At most 30 files of a release are checked, and 5,000 packages read. A file whose
attestation could not be fetched is left out and counted in the step's note. npm provenance older than SLSA v1
is stored as unverified. While PyPI has its provenance switched off, or when an
answer cannot be read, what was known stays and the version is asked again on the next run.

`nimbus connector remove github` stops a run and deletes everything it stored. As with every removed
connector, syncing starts again only after you store a token **and restart the gateway**. `nimbus data delete
--service supply_chain` deletes the data alone, and a run in progress stores nothing more; the next run reads it again while a repository is listed.

## GitHub watched repositories (`[github]`)

The GitHub sync also looks for pull requests opened by Dependabot and Renovate on a set of watched
repositories and stores what each one bumps (`bot_pr`, `dependency_bumps` and the other keys on the
`github` / `pr` item). The set is the GitHub repositories of your declared services (`[ci.service.*]`
and `[metrics.dora.*]`), the repositories of Backstage `Component` entities, and this list:

```toml
[github]
watch_repos = [
  "acme/api",             # owner/repo
  "github:acme/web",      # or github:owner/repo
]
```

A single-line or a multi-line array both work. An entry that is not a GitHub `owner/repo` is skipped
with one warning on stderr per distinct config text; an unknown key under `[github]` is warned the
same way. Entries are de-duplicated without regard to case, and at most 50 repositories are watched
(the first 50 by name; the rest are skipped, with a warning on each sync). The list only names repositories: the
requests go to the one GitHub host your Vault names (github.com, or the Enterprise Server set with
`nimbus connector auth github --api-base`), never to another host. With no `[github]` section, only
declared services and Backstage components are watched.

**Stated bounds.** Each repository is searched at most once an hour, and one that fails backs off an
hour. The first run reads open PRs and PRs closed in the last 365 days; later runs read PRs updated
since the last run. At most 3 pages of 100 per search: the first run searches open and closed PRs separately, so up to 600 PRs per bot per repository, and later runs up to 300. A capped run still advances, so hits past the newest 300 of a search are not read again unless the PR changes; at most 17 searches
and 10 detail fetches per sync tick, all through the shared GitHub rate limiter. Closed and merged PRs
are not detail-fetched. A PR that lists more than 100 bumps keeps the first 100; `ecosystem` is `null`
when the bot does not name one that Nimbus maps. A Renovate table cell with an unescaped `|` breaks
that row. Nothing reads these keys yet.

## Code symbols and imports (`code_index`)

A `[[filesystem.roots]]` block with `code_index = true` indexes one `filesystem` / `code_symbol` item per
public declaration, with its file, line and a short excerpt; `nimbus why`, `nimbus impact`, search and the
secret scan read them. JavaScript and TypeScript: exported functions, classes, constants and types. Python
(`.py`): functions, classes and `UPPER_CASE` constants at the start of a line whose name has no leading
underscore. Go (`.go`): exported functions, types, constants and variables, and methods, stored as
`Type.Method` (`nimbus why Method` finds one too).

`code_max_files` sets how many code files of the root are indexed, for symbols and for imports: 1 to 5000,
2000 when absent (a larger number is lowered to 5000; anything else is ignored). The sync logs a warning
when a root has more.

**Stated bounds.** In a git repository at most 300 changed files that declare something are indexed per sync, over all
roots, because each costs one `git blame`; the rest follow at the next sync, so a first index of 2,000 files takes about an
hour. Python test files (`test_*.py`, `*_test.py`, `conftest.py`), Go test files and Go files marked
`// Code generated … DO NOT EDIT.` have no symbols. Python names inside an `if`, `try`, class or function are
not read, nor is `__all__`; Go must be formatted with gofmt, and build tags are not read. At most 200 names
per Python or Go file. `__pycache__`, `site-packages`, a folder holding `pyvenv.cfg` and a `vendor` folder
holding `modules.txt` are always skipped, whatever `exclude` says.

### Imports

A `[[filesystem.roots]]` block with `code_index = true` (the default `nimbus init` writes) also indexes,
beside the exported symbols, the modules each JS/TS and Python file imports: one `filesystem` /
`code_import` item per file, with the package names it imports. **Stated bounds.** At most `code_max_files` files per
root (in walk order; a file past that is not indexed and leaves the index at the next complete prune), directories 10 levels deep, the first 256,000 characters of a file, and 200 modules per file. Relative imports, Node core modules, and schemed specifiers (`node:`,
`bun:`, `npm:`, `jsr:`, `https:`) are dropped, as is any name that is not npm package syntax. Python
import names are not distribution names (`import yaml` is stored as `yaml`, not `PyYAML`). Comments and
strings are not parsed, so an import inside a comment can be counted. Go files are not read for imports. Only a root read completely in
one sync tick is pruned: a root that is missing, unreadable, removed from config or switched to
`code_index = false` keeps its `code_import` items until it is read again, and removing every root
prunes nothing. The exported-symbol (`code_symbol`) items are pruned the same way, per root: a file
re-read after an edit keeps only the symbols it exports now, and after a complete walk the symbols of a
file the walk no longer finds (deleted, renamed, or newly excluded) are removed. A walk that hit an
unreadable directory skips that root-wide removal (files it re-read are still replaced); a missing root,
or a root removed from config, prunes nothing. Nothing reads the `code_import`
items yet.

## `nimbus access unused`

The twenty-third built-in agent: **which AWS permissions nobody used**, from the local index only. Turn it on under [`[access_review]`](#access-review-access_review) first; Nimbus then has to watch each grant for `unused_days` (30 or more) before it calls anything unused.

```bash
nimbus access unused                 # every policy with an unused permission, the riskiest first
nimbus access unused deploy-role     # one policy, user, role or group, by name or ARN
nimbus access unused -- -deploy      # a name that starts with a hyphen
```

`--json` prints the typed findings instead of the brief.

| Section | What it says |
|---|---|
| Summary | How many permissions are unused, how many look unused so far and when the first of those counts, and how many cannot be told. |
| Unused permissions | Per policy: who holds it, and each unused entry with its statement and its last recorded use. At most 40 policies with 40 entries each. With a name, every policy it holds, with the reason when one is not judged. |
| Not judged | How many policies are left out, by reason, and which ones nobody has. |
| Gaps | What could not be read. |

**It changes nothing.** What is never called unused, and what to know before you remove a permission, is under [the section's own heading](#access-review-access_review). When what IAM grants was not read whole in the last 48 hours, the brief says so and lists nothing.

**One notification.** After a run in which a policy got its first unused permission, Nimbus shows one notification, at most one a day: a count and this command, never a name.

**Local socket only**, with every restriction of `nimbus security`: not on HTTP, ChatOps, MCP or the desktop allowlist, refused over LAN, served only to a `cli` or `ui` connection. No model, local or remote, ever sees it.

## `nimbus access draft`

Opens a **pull request that takes unused permissions out of one policy**, in the Terraform files you listed under [`[[access_review.terraform]]`](#access-review-access_review).

```bash
nimbus access draft deploy                          # every unused permission of the policy
nimbus access draft deploy --only 'sqs:*' --only sns:Publish
nimbus access draft 'arn:aws:iam::123456789012:role/ci#inline-name'   # an inline policy, when its name is not the only one
nimbus access draft -- -deploy                       # a name that starts with a hyphen
```

You approve three steps at the terminal, one by one: the branch, the commit, the pull request. There is no `--yes`, and without a terminal the gateway is not called. Nimbus never merges, and nothing changes in AWS until you merge and apply.

**It drafts only what it can prove.** The policy has to be written out in full, as `jsonencode({ ... })` or a JSON heredoc, in one `aws_iam_policy`, `aws_iam_role_policy` or `aws_iam_user_policy` resource of a listed file, and its text has to be the same as the live policy. After the edit the new text is read again and has to be the old policy without exactly those permissions. It stops, and says why, for variables or functions in the document, an `aws_iam_policy_document` data source, two resources that could write the policy, a policy nothing would be left of, a file over 32 KiB, a listed file that is missing or cannot be read whole, and a GitHub Enterprise Server.

The branch, commit and pull request name the policy and its permissions, and no account id, ARN, user or role. An account id inside the policy's own name is left out; the rest of the name is shown as it is in your file.

| Exit code | Meaning |
|---|---|
| `0` | The pull request is open. |
| `1` | It stopped. The reason is printed, and the name of a branch it may have left. |
| `2` | Wrong usage, or no terminal. |

`--json` prints the gateway's answer.

## Access review (`[access_review]`)

Every six hours Nimbus reads what AWS IAM grants in your account and when each permission was last used, so
that unused ones can be found. **It only reads.** It uses the stored `aws` credential and the `aws` command,
and needs no Vault key of its own.

**Off by default:**

```toml
[access_review]
aws = true
# unused_days = 30     # 30 to 365
# ignore = ["arn:aws:iam::123456789012:role/break-glass*"]
```

| Key | Default | Meaning |
| --- | --- | --- |
| `aws` | `false` | Read IAM. Turning it on needs a gateway restart. Turning it off deletes what was stored at the next start. |
| `unused_days` | `30` | How long nobody may have used a permission before it counts as unused. |
| `ignore` | `[]` | IAM ARNs, at most five `*` in each. A policy that one of these users, roles or groups holds is never judged. List every role that is meant to look unused, such as a break-glass role. |

For [`nimbus access draft`](#nimbus-access-draft), name the files your policies are in:

```toml
[[access_review.terraform]]
account = "123456789012"
repo = "acme/infra"       # on github.com
base = "main"
files = ["iam/policies.tf", "iam/roles.tf"]
```

Nimbus reads these files and no others, and only when you run that command. A section with a mistake in it is
refused whole, and `nimbus config explain access_review` names the mistake. A role pack cannot set it.

**What the credential must be allowed to do:** `iam:GetAccountAuthorizationDetails`,
`iam:GenerateServiceLastAccessedDetails`, `iam:GetServiceLastAccessedDetails` and `account:ListRegions`. When one is missing, the
sync fails and names it.

**Nothing is reported in the first 30 days** (or `unused_days`). AWS gives no date for an inline policy or for
an attachment, so Nimbus counts from the day it first saw that grant itself. An edited policy, a new holder,
or a role made again under its old name starts the count again. So does more than a week without a good
read, for example with the computer off; a weekend does not.

**Nothing is reported while a Region is on that AWS records no use in.** IAM tracks most Regions but not the
newest, such as Calgary (`ca-west-1`): what is used there would look unused. The days are counted from the first
read that finds no such Region on. One switched on and off again between two reads is not noticed.

**What is never called unused:**

- a policy held by an ignored principal, a service-linked role or a group, or used as a permissions boundary;
- `Deny`, `NotAction` and `NotResource` statements, `*`, and anything that covers `iam:PassRole`, which AWS
  does not track;
- an action AWS does not track, and a pattern such as `s3:Get*`, while its service is in use.

**Know before you act on it:** AWS counts a denied attempt as use, a job that runs once a quarter looks unused
after 30 days, and AWS's own data can be four hours behind. At most 100 use reports are read in a run, so an
account with more than about 800 policies, users and roles to ask about cannot be kept fresh; those without a
fresh report are not judged. This has not been run against a real AWS account yet.

`nimbus connector remove aws` stops a run and deletes everything it stored. `nimbus data delete --service
aws_access` deletes the data alone; the 30 days then start again.

## Okta and FireHydrant

Two connectors for security incidents. Neither has a section in `nimbus.toml`; each starts when its keys are in the Vault.

```bash
nimbus vault set okta.org_url        # https://<your organization>.okta.com, or your custom domain
nimbus vault set okta.token          # an API token
nimbus vault set firehydrant.token   # a FireHydrant bot token
```

**Okta.** Nimbus reads the security events of the System Log: threats Okta reports, locked accounts, changed or denied sign-in factors, admin rights given or taken, API tokens, policy changes, suspensions, and sign-ins that failed. It never reads a sign-in that worked. The events are kept for 90 days in a table of their own: `nimbus search`, `nimbus ask`, shares, other people's gateways and outside agents do not see them ([I73](../SECURITY-INVARIANTS.md)). A token of an account with the Read-only or the Report administrator role is enough to read; suspending an account needs a role that may do that. OAuth service apps are not supported.

**FireHydrant.** Nimbus indexes your incidents (name, summary, description, severity, priority, milestones, services, environments, tags), 90 days back at first. No person's name or email address is kept.

**The four writes.** One command, `nimbus security respond`:

```bash
nimbus security respond suspend 00u118oQYT4TBGuay0g4 --login dana@example.com
nimbus security respond unsuspend 00u118oQYT4TBGuay0g4 --login dana@example.com
nimbus security respond resolve <firehydrant incident id>
nimbus security respond close <firehydrant incident id>
```

It needs a terminal, and takes no `--yes` and no scripted consent. Nimbus reads the account or the incident first and shows its state in the approval prompt; for Okta you approve by typing `okta/suspend <login>` (or `okta/unsuspend <login>`). `--login` must be the login of that user id, or Okta's connector refuses before the change. An account is suspended only from `ACTIVE`, and an incident that is already resolved or closed is refused. FireHydrant's email to subscribers is not sent. Exit code 0 means the change was sent and a read afterwards showed it. `Sent, but not confirmed` (exit code 1) means it was sent and not seen: check it in Okta or FireHydrant. `--json` prints the reply. No model, workflow step, standing rule or outside agent can make one of these changes (a runbook can, one approved step at a time, on an incident-engine record).

**Stated bounds.** Neither was run against a real account. Okta documents that a suspension ends the account's Okta sessions; whether tokens and sessions already open in other apps end with it is not confirmed. An incident too busy to read in one-hour windows is marked as cut.

**The brief.** `nimbus incident security <id>` puts together what the index knows around one security incident:

```bash
nimbus incident security PXXXXX                # the provider's id, an item id or a record id (inc_...)
nimbus incident security '#42' --since 7d      # a FireHydrant incident by its number; look 7 days back
nimbus incident security okta:<event uuid> --json
nimbus incident security guardduty:<finding id>   # a threat Amazon GuardDuty found (or the id of its record, inc_...)
```

| Flag | Description |
|---|---|
| `--since <duration>` | How long before the incident's start to look for sign-in events and deployments, `1h` to `90d` (default `24h`). The window ends with the incident, or now while it is open. |
| `--json` | Print the typed findings instead of the brief. |

The id may be a FireHydrant or PagerDuty incident, a Jira Service Management alert, a Wiz threat detection, a [GuardDuty threat](./security.md#aws-security-services-aws_security), a GitGuardian incident, or an Okta event. The brief lists the addresses, links and SHA-256 hashes seen (written so that nothing opens them by accident), the Okta events that share an address or an account with the incident, the services it touches and their owners, what Wiz reports open on those services, their deployments in the window that still have open critical or high findings, your matching runbooks, and commands you may want to run. Nimbus runs none of them. An indicator is something that was seen, not a verdict.

What could not be read is said above the summary, and an empty section says whether its source was read. A service is found by its name (FireHydrant, a Wiz or GuardDuty service tag), by `pagerduty_services` of a `[ci.service.*]` block, by the incident record (Jira) or by the finding's repository. **Local socket only**, with every restriction of `nimbus security`; no model rewords it.
