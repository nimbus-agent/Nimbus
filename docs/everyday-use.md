# Everyday use

The commands you use once Nimbus is [installed](./README.md#quick-start), by task. Part of the [Nimbus documentation](./README.md).

## Start the Gateway

```bash
nimbus start     # Start Gateway as a background process
nimbus status    # Verify it's running; check connector health
nimbus doctor    # Re-run any time something seems off — checks Bun, Vault, Gateway, index, vector search, …
```

## Authenticate services

```bash
# Cloud storage & communication
nimbus connector auth google_drive # OAuth PKCE — opens browser; also gmail, google_calendar
nimbus connector auth onedrive     # also outlook, teams

# Developer services
nimbus connector auth github       # PAT — stored in OS keystore
nimbus connector auth gitlab
nimbus connector auth linear
nimbus connector auth jira
nimbus connector auth slack

nimbus connector list              # All connectors + sync status
nimbus connector sync github       # Manually trigger a sync cycle
```

## Query

```bash
nimbus ask "Find all PDFs I received by email last month that I haven't opened"
nimbus ask "Which of my open PRs mention payment-service?" --devil   # argue against the plan
nimbus search "quarterly review" --service google_drive --type file --limit 20
```

## Built-in agent briefs

Read-only, no HITL, and they render deterministically with no LLM configured:

```bash
nimbus why src/auth.ts:42                 # line provenance across six lanes
nimbus expert payment-service             # who has the most context
nimbus impact src/billing/retry.ts        # reverse-dependency blast radius
nimbus catchup --since 7d                 # personalized retrospective digest
nimbus owners src/billing/                # ownership graph
nimbus glossary                           # mined domain terminology
nimbus decisions                          # implicit ADRs
nimbus pre-mortem <epic-ref>              # comparable-history risk brief (Jira epic, linear:<project> or monday:<item id>)
nimbus negotiate --person <id> --since 90d  # cited contribution brief
```

## Local compute

Every command here is **off by default**, and each asks for your approval in a different shape.
`nimbus exec` and `nimbus computer` obtain it for the exact thing they are about to do — the
verbatim script, the exact browser launch envelope, the complete command line — in a gate that
lives in the executor, not the prompt. **`nimbus media understand` has no such per-run gate**: the
local pass is governed by configuration alone (`[multimodal] enabled` plus a per-root
`media_index`, both false by default), so enabling it is the whole of the decision. Its *remote*
arm is gated differently again — the decision is made once, up front, per artifact, by
`nimbus media allow-remote`, and the pass never prompts on its own: an artifact you have not
granted is understood locally, silently. `nimbus tool` splits the difference again: creating a tool
is approved verbatim once, and *saving* one takes a second, stronger approval, because persisting a
tool consents to running it in every future session, unattended. `nimbus fleet` asks for nothing at
run time at all — a fleet job is read-only, so configuring it *is* the decision. Full detail,
including what each sandbox does and does not confine, is in
[`cli-reference.md`](./cli-reference.md); the design behind all of it is in
[`architecture.md` § Spine S2 Subsystems](./architecture/local-compute.md#spine-s2-subsystems).

```bash
# Run code in the platform sandbox, with no network at all — loopback included.
# You approve the verbatim body; the LLM cannot invoke this. [code_execution] enabled = true
nimbus exec --file ./script.ts --timeout 5000

# A confined headless browser, or a confined line-oriented shell. You approve the session
# envelope up front and then every actuating step. [computer_use] enabled + allowed_lanes
nimbus computer browser --origin https://github.com
nimbus computer terminal --cwd ./my-project
nimbus computer sessions

# Transcribe local audio/video with whisper-cli, caption images with a local vision model,
# and index the result as searchable text. [multimodal] enabled + a per-root media_index
nimbus media understand --limit 10

# Let ONE configured vendor describe ONE still image — never audio, never video. Durable,
# revocable, per artifact; without it the same image is captioned locally. [multimodal] remote_vlm
nimbus media allow-remote <itemId> --vendor gemini
nimbus media grants list
nimbus media grants revoke <itemId>

# Have a model draft a tool into a Nimbus-authored skeleton you approve verbatim. The tool
# process gets NO network; its one door out is a host-checked, ledgered gateway broker.
# [tool_generation] enabled = true
nimbus tool create --description "look up a package on npm" --host registry.npmjs.org
nimbus tool list
nimbus tool save <tool-id>       # a SECOND, standing approval — survives a restart
nimbus tool revoke <tool-id>     # its withdrawal path; drops all four halves together

# Standing read-only agent jobs on idle local hardware, with durable briefs.
# [fleet] enabled = true + at least one [[fleet.job]]
nimbus fleet status
nimbus fleet run <job> --force
nimbus fleet digest --since 7d   # what moved since each job's previous brief
```

## Metrics and proof

```bash
nimbus metrics dora --service payment-service     # four DORA metrics, one window
nimbus stats mttr --service payment-service --window 90d --bucket 1w --json
nimbus prove --since 24h                          # what left the machine
nimbus egress verify                              # BLAKE3 chain integrity
```

## Observe and debug

> **First debugging step:** run `nimbus doctor`. It checks your Bun version, vault availability, Gateway connectivity, index health, and connector states — and prints actionable remediation for anything it finds.

```bash
# Structured index queries
nimbus query --service github --type pr --since 7d --json
nimbus query --sql "SELECT title FROM item WHERE pinned = 1" --pretty

# Diagnostics and slow queries
nimbus diag
nimbus diag slow-queries --limit 10

# Index QUALITY, not size: per-connector embedding coverage, stale connectors with the
# reason distinguished, and a 0-100 confidence score. `nimbus doctor` warns below 60.
nimbus index health

# Connector health history
nimbus connector history github

# Re-ingest a connector at a specified depth (prunes existing body/embeddings; writes audit entry)
nimbus connector reindex github --depth metadata_only

# Database integrity
nimbus db verify
nimbus db repair --yes    # no preview: run `db verify` first
nimbus db snapshot
```

## Configure

```bash
nimbus config list
nimbus config get llm.local_model
nimbus config set llm.local_model llama3.1
nimbus config validate
nimbus connector set-interval github 15m

nimbus profile create work
nimbus profile switch work        # takes effect on the next Gateway start
nimbus profile list
```

## Run a script

```bash
nimbus run ./weekly-cleanup.yml
```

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

`nimbus run ./weekly-cleanup.yml --dry-run` shows what would run and changes nothing. A real run starts at once and stops at each write for your approval, unless a standing rule of yours covers it. A step can also be a line of plain text; it only reads, and needs a remote model (`[llm.remote.<vendor>]`).

## Install an extension

```bash
nimbus extension install com.nimbus.readwise
nimbus extension list
```

> **Installing an extension does not run it.** Approve it with `nimbus extension approve` to call its tools via `nimbus connector call ext_<id>`, or pass `--model` to offer its tools to the agent (each call still asks your approval). See [Extensible](./cli/extensions.md).

The complete command reference — every subcommand, flag, exit code, and the full `nimbus.toml` schema — is [`cli-reference.md`](./cli-reference.md).
