# Examples

Questions and commands for on-call, security, platform and data-engineering work. What a question returns depends on the services you connected, so the questions stand here without an answer. To see real output without connecting anything, run `nimbus demo`; the [README](./README.md#what-it-does) shows a part of it.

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
