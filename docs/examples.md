# Examples

Questions and commands for on-call, security, platform and data-engineering work. What a question returns depends on the services you connected, so the questions stand here without an answer. To see real output without connecting anything, run `nimbus demo`, as below.

## Example session

This is real output of `nimbus demo`, shortened where you see `…`. The people, pull requests and incidents in it are made up.

```text
$ nimbus demo
Seeded the synthetic "Acme" org: 8 people, 148 items.
A page just fired: P1 on payment-service. Its brief was assembled before anyone asked.

── [1/4] On-call triage ────────────────────────────────
$ nimbus --demo oncall pushed
# Incident payment-service: 5xx rate above 5% on /v1/charges
…
- Severity: p1 (as reported: P1)
- Status: open (as reported: triggered)
…
- Change candidate, the last deployment before the alert: Deploy payment-service → prod (4ec7667) - 11 min before, prod, success, commit `4ec76675c08d` (timing only, not a proven cause; rule: last_deployment_before_open)
…
- Pull request: [Cap PSP retry backoff at 8s (PAY-231)](https://github.example/acme/payments/pull/412), merged 2026-12-28 13:30 UTC (+18 -6, 2 files) (rule: graph:deployed+merged_as)
- CI run: Deploy production, success (rule: graph:built_by)
…
- payment-service: charge latency p99 above 4s - pagerduty, opened 2026-12-07 16:30 UTC, closed 2026-12-07 18:05 UTC (provider) (rule: same_service_prior)
…
- On call: Sam Rivera (you) on payment-service primary until 2026-12-28 22:30 UTC
…
Run it: `nimbus --demo oncall pushed pagerduty:PDEMO412 --remediate`. You approve the exact action at your terminal; this push approves nothing.

── [2/4] Why this line changed ─────────────────────────
$ nimbus --demo why src/retry/backoff.ts:42
…
## Authorship
- **Dana Okafor · 4ec76675c08d** — 2026-12-28
  Cap PSP retry backoff at 8s (PAY-231)

## Pull request
- **[#412 Cap PSP retry backoff at 8s (PAY-231)](https://github.example/acme/payments/pull/412)** — 2026-12-28
  Opened by Dana Okafor · Reviewed by Lee Chen

## Ticket
- **PAY-231 PAY-231: retry storms on card-authorization timeouts** — 2026-12-19
  Referenced from the merged PR.
…
```

## Release readiness

```bash
# Release readiness — cross-service without tab-switching
nimbus ask "Which of my open PRs have failing CI and are blocking the release branch?"
```

## SecDevOps — CVE exposure

```bash
# SecDevOps — correlate security signals with your codebase
nimbus ask "Which repos have critical Dependabot alerts with open PRs touching the affected packages?"
```

## Infrastructure — Terraform drift

```bash
# Infrastructure — query state across providers
nimbus ask "What Terraform drift has been detected since last week's deployment?"
```

## Data lineage

```bash
# Data lineage — answered from the local index, no warehouse query
nimbus ask "The Q1 revenue dashboard shows zeroes — which upstream model broke?"
```

## Expert routing

```bash
# Expert routing — find who has the most context on a topic
nimbus ask "who has the most context on the payment retry logic?"
```

## Blast radius

```bash
# Blast radius — answered from the relationship graph before you push
nimbus ask "what services depend on src/billing/retry.ts, and which dashboards or pipelines would feel a change to it?"
```

## Consent-gated automation

A workflow file lists the steps to run. This one archives read mail that is still in the inbox after 60 days:

```yaml
# weekly-cleanup.yml
name: weekly-cleanup
steps:
  - kind: query                     # read mail still in the inbox after 60 days
    label: old-read-mail
    query:
      service: gmail
      type: email
      where:
        - { metadata: labelIds, notContains: UNREAD }
        - { metadata: labelIds, contains: INBOX }
        - { olderThanDays: 60 }
      select: metadata.threadId
      distinct: true
      limit: 200
  - kind: write                     # asks you about each thread it would archive
    tool: gmail_thread_archive
    input:
      threadId: { from: old-read-mail, column: metadata.threadId }
```

Look at it first. This shows what would run and changes nothing:

```bash
nimbus run ./weekly-cleanup.yml --dry-run
```

```text
{
  "runId": "38150e5d-5b49-4217-b9a5-86ab449c8308",
  "status": "preview",
  "dryRun": true,
  "stepResults": [
    {
      "label": "old-read-mail",
      "status": "preview",
      …
      "hitlActions": []
    },
    {
      "label": "step-2",
      "status": "preview",
      "output": "write gmail_thread_archive {\"threadId\":{\"from\":\"old-read-mail\",\"column\":\"metadata.threadId\"}}",
      "hitlActions": [
        "gmail.thread.archive"
      ]
    }
  ]
}
```

`hitlActions` names what will ask for your approval. A real run, without `--dry-run`, starts at once and stops at each write for your approval, unless a standing rule of yours covers it.
