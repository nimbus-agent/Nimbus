# Asking and searching

Questions in plain words, searches of the index, the terminal app, saved conversations and what Nimbus remembers of them. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

`[persona]` and `[personalization]` set the tone and the length of the answers: see [Tone and personal preferences](./configuration.md#tone-and-personal-preferences).

## Querying and Asking

### `nimbus ask`

Ask the agent a natural-language question or give it a task. The agent answers from the local index; it only calls live APIs when freshness is required. Any destructive or outgoing action requires HITL consent before it executes.

If `[llm].prefer_local = true` and a local provider is available, `nimbus ask` routes open-ended conversational answers through the local model. With Ollama, set `[llm].local_model` to any pulled model name; if no remote classifier API key is configured, Nimbus falls back to local indexed-context answering instead of failing before the local model can run.

**Finding files by name.** "Find files named report" lists the files under your folders (`[[filesystem.roots]]` and `nimbus index add`) whose names match, newest first. No indexing, connector or account is needed. `*` and `?` are wildcards; without either, the name must contain the text. Case is ignored, and a pattern with a `/` is matched against the path below the folder. The folder's `exclude` names are skipped and links below a folder are not followed. A folder named in the question must be inside one of yours. A search stops at 100 files, 200,000 entries, 5 seconds or 40 levels, and says so. Only folder listings are read, never a file's contents. Nimbus writes the list itself: no found name is sent to a model, and the turn is not saved in the session or in memory. The question itself does go to the model that reads its intent. A question about mails, issues, notes or what a document says is not a file search. When nothing is found, or no folder is set up, one line says so and the answer from the index follows. Only this command (and `nimbus repl`) offers the search; the desktop app, editors, ChatOps and outside agents do not. Nimbus does not move or rename files.

**Commits and dependencies.** The indexed context is found by the question's words. A question that names commits ("when was the last commit?") or dependencies ("which npm packages does this repository depend on?") also gets the newest indexed commits (of local repositories; a forge's commits are not indexed as items) or indexed dependencies, in at most half the context, each commit with its date. An author's name is added only when the answer cannot leave the machine (every model route for the turn is local and no remote agent can take over); an email address never is. Not on an `--at` turn.

**Connector writes (Phase 9.7 PR A5b).** `nimbus ask` declares itself the owner's CLI (`session.declareKind { kind: "cli" }`) as its first frame, which is what lets the gateway offer the model your enabled connector writes (see [`nimbus connector writes enable`](./connector-writes.md#nimbus-connector-writes-enable-service---wave-234--disable-service--status---json)). A write is offered only on that kind of turn, and each call the model makes asks you first, with the typed preview of the exact input and the line `Requested by: the model`; if you decline, the model is told only that the write was declined. A write whose row declares a before-state reader (Phase 9.7 PR B0b) also shows a `Before:` block after the new values: the target's current state, read just before the prompt (at most 20 fields, then `(N more fields not shown)`), or `Before: unavailable (timeout|failed|not configured|policy requires approval)`; the model never sees it. Seven rows have a reader since Phase 9.7 B1: the GitHub, GitLab (issue and merge request), Jira, Linear, Notion and Confluence comments, which show the target's title and state; since B2, nine issue writes have one too (GitHub and GitLab labels, assignees and state show the issue's labels, assignees and state; Jira and Linear update show its status or assignee; the Jira transition shows `From`, `Transition` and `To`); since B3, five page writes (21 in all): a Notion page create shows the parent page's title; a Notion page update shows the current value of each property it names (at most ten); a Notion block append shows the page's title and first five blocks (text only; `Blocks: (no text)` when there is none); a Confluence page update shows whether your `versionNumber` matches, the current length and the start of the body; a Confluence append shows the length and the end of the body; since B4a, a Google Drive file create (22 in all) shows the folder the file lands in (the root of My Drive when you name none): its name, whether it is a folder, whether it is shared (`Shared: yes: the new file is visible to everyone this folder is shared with`), its owner and whether it is in the trash; since B4b, the Obsidian daily-note append (23 in all) shows the vault, the daily note's path, whether it exists (`no: the append creates it (and its folder)`), its length and its end; since C1, the Drive move, rename and trash, the OneDrive move, the GitHub PR close and the three PagerDuty writes (31 in all), since C2 the GitHub branch create, pull request create and update and the GitLab merge request update (35 in all), and since C3 the two LaunchDarkly writes, the Flagsmith write and the two Jira alert writes (40 in all), and since D1 the 28 Wave 4 rows (68 in all; the never-offered Bitbucket merge among them) show their before state too. Every value is capped at 1,000 characters, with a `(<n> more characters not shown)` marker. **What is offerable:** a write needs a typed preview, and at wave 4 also a `before` reader (or a `bound` prepare step) and a confirm target, and is never a mail send or the Bitbucket merge (no head precondition) (owner ruling OR-W34-1: the model writes drafts, you send them); today that is 130 model-offerable writes out of 148 registered rows in `packages/gateway/src/connectors/connector-writes/` (the 94 below and the later Phase 9.7 D3a/D3b, Phase 8, Phase 10 and Phase 12 slice 5 additions, each offered at the wave its row declares (Phase 10's `gmail_thread_archive` is wave 2, Phase 12 slice 5's triage writes wave 3), plus the two multi-file commits of D1c and the two infrastructure applies of D2, which need `--wave 4`: you see the whole diff and type `github/commit <owner>/<repo>@<branch>` or `gitlab/commit <project>@<branch>`; a commit touching a CI, workflow, hook, `CODEOWNERS`, `.gitattributes` or `.gitmodules` file, or holding credential-looking text, is refused for the model before any prompt, and the model is never asked for the branch head, which Nimbus reads and pins): the 12 message and comment writes (Slack post and DM, Teams channel and chat posts, Discord post as the bot, and the seven comments above), since B2 the 13 issue writes (issue create on GitHub, GitLab, Jira and Linear, Jira and Linear update, the Jira transition, GitHub/GitLab labels, assignees and state), and since B3 the 9 draft and page writes (Gmail, iCloud and Outlook drafts, which name every recipient and send nothing; Notion page create, update and block append; Confluence page create, update and append), and since B4a the 3 calendar and Drive creates (an Outlook or iCloud calendar event, whose prompt names every attendee and the time zone, and a Google Drive file, shown in full), and since B4b the Obsidian daily-note append (the appended Markdown in full; it can run only while you approved it, because that approval is also the Obsidian sandbox's write grant), and since C0 the 10 wave-3 refreshes and data-quality writes (Tableau data source and workbook refresh, Looker datagroup trigger and scheduled-plan run, Power BI dataset and dataflow refresh, Monte Carlo and Bigeye acknowledge and resolve: two each), and since C1 the 8 wave-3 file, pull request and incident writes (the Google Drive move, rename and trash, the OneDrive move, the GitHub pull request close, and PagerDuty acknowledge, resolve and escalate, which need `nimbus connector auth pagerduty --token <token> --username <email>`), and since C2 the 6 branch, pull request and merge request writes (GitHub and GitLab branch create; pull request and merge request create and update: the update prompts show the current title, state and base, `RETARGETS` for a changed base or target branch, and for GitLab whether the new title marks the merge request ready or draft), and since C3 the 5 flag and alert writes (the LaunchDarkly flag toggle and percentage rollout, the Flagsmith feature-state set, and the Jira Service Management Operations alert acknowledge and close: a flag prompt names the environment first, a rollout prompt lists every variation's percentage before and after and the write is refused unless it names every variation, and an alert prompt says the action is asynchronous and that Nimbus does not confirm it took effect), and since D1 the 27 Wave 4 writes (merges, the branch delete and tag create, CI runs and cancels, AWS Lambda, EC2 and ECS operations, Argo CD and Flux syncs and rollbacks, MLflow stage changes, Snowflake tag writes, and the Outlook, iCloud and OneDrive deletes; offered only after `nimbus connector writes enable <service> --wave 4`), and only those you approved for an enabled service. A post to a channel ChatOps listens on, a broadcast mention (`<!here>`, `@all`, a team mention, in a message, comment or issue title or body), a GitLab quick action (a line starting with `/` in a note, an issue description or a merge request description), a GitLab scoped label (`key::value`), a Linear reassignment of an issue that already has an assignee, an Outlook event time with its own offset or `Z` (give the zone in `timeZone`), an iCloud event time that is not UTC `YYYYMMDDTHHMMSSZ`, an iCloud event field or attendee with a line break or control character, and (since B3r) a draft, page, note or file body that loads remote content (an `<img>` or CSS `url(` to an external URL, a `<link>`, `<iframe>` or `<base>`, a Confluence `ri:url` image, a macro outside the inert list or a `jira` macro `url`/`baseurl`/default parameter, a Notion `external` file, embed or bookmark, an Obsidian `![...](...)` image or a `mermaid` block holding a URL, or in a Drive HTML, XHTML or SVG file, or one named `.html`, `.svg` or another markup extension, an SVG `<image>`/`<use>` link, `<foreignObject>`, an `xml-stylesheet` or an external DOCTYPE; plain links are allowed), (since B3w) a Teams HTML message, or a GitHub, GitLab or Linear Markdown body, with an image (`![...]`, `<img>`, `<picture>`, `<video>`) or a diagram fence or `::include` that names a URL (or, in a PlantUML, Vega, D2, Structurizr or Kroki fence, a loader such as `!include`, `%load_json`, a Vega `url`/`signal`/`expr` or a `${...}` substitution, whatever its arguments) (code blocks are not exempt; a relative HTML `<img src>` is allowed on the forges), and an Outlook mail send whose HTML body loads remote content (MCP act door; the model is never offered sends) are refused with a fixed text and nothing is sent, as is a write to the tribal knowledge base and (since B3) an update or append of a page inside it (for Confluence, a page with the knowledge-base page among its ancestors; a page in the knowledge-base space is also refused when the read cannot show its ancestors). A Wave 4 write asks you to type its target line; a target whose value holds the literal text that follows it in the line (a `#` inside the repository of `merge <owner>/<repo>#<number>`, a space in a name of a `scale <name> to <n>` line) or a list element with a space is refused before the prompt, because the typed text would not identify one target (a branch such as `feat/x` or an image reference is fine, and `=` is allowed in a value). Since D1, a Wave 4 write the model proposes is also refused, with no prompt, when its target's current state cannot be read (the read failed or timed out, or showed nothing): the model is told `the current state of the target could not be read, so nothing was sent`, and the 5 s read cap can expire on a CLI cold start. A GitHub merge must name the pull request's current head commit as `sha`, a GitLab merge that names one must match it, and a CircleCI trigger may not set both a branch and a tag. An older gateway without `session.declareKind` simply offers none.

```bash
nimbus ask "Find all PDFs I received last month that I haven't opened"
nimbus ask "Which of my open PRs mention payment-service and have failing CI?"
nimbus ask "What caused the payment-service alert — what deployed recently?"
nimbus ask "Summarise everything that happened across my projects this week"
```

A streamed answer always ends with a newline, so the shell prompt never lands on the same line as the answer's last line (the CLI adds one when the stream stops mid-line, for instance after the `_Note: this answer was given N indexed items..._` footer).

**Naming a source.** With a local model, "only GitLab" (or "GitLab only") uses nothing else, also when GitLab has no match. "On GitLab" searches GitLab first, and every source only when GitLab gives nothing. A line under the answer says so. "What is open in acme/shop?" and "what was merged on GitHub?" read the matching issues and pull requests as a list, newest first. Words in quotes are what to look for, never a source or a state, and a question that leaves a state out ("which are not closed?") gets no such list and no count. A source counts by its product name, in English questions; a remote model chooses its own searches.

**By time.** "Which Jira tickets were updated this week?", "pull requests merged yesterday" and "the newest incident" are read from the index as a list, newest first, with a line that gives the number and the exact dates. It knows opened, merged, resolved, started and updated (deployments start; tickets and pull requests are updated), `today`, `yesterday`, `this week`, `last week`, `this month`, `last month`, `in the last 3 days`, `since Monday` and `since 2026-12-01`. "This week" and "last week" are weeks of the calendar; "in the last week" and "past week" are the last 7 days. A week starts on Monday; `week_start = "sunday"` or `"saturday"` under `[time]` in `nimbus.toml` changes that, also for the weekly cost figures. "Updated" is the LAST change the source reported: a ticket changed last week and again today is not in "updated last week", and the index does not know what was changed or by whom. A question with a topic, a person or a field in it goes to the word search.

**Who a ticket is assigned to.** When the answer cannot leave the machine, "which open Jira tickets are assigned to Dana?", "… assigned to me?" and "… unassigned?" list the matching Jira, Linear or Azure DevOps tickets, last changed first; monday.com has "me" and "unassigned" only. Without a state word it means open. The name must fit whole words of one person's name: with nobody or several people of that name, nothing is listed and a line says why. A line under the answer gives the number, and how many tickets do not say who has them (`nimbus index rebody` fills in older ones). The model also reads who has a ticket that you ask about by its key. The question must name the source; a team, two people, or a time or due date beside the name is answered by the word search, or not listed. With a remote model, over HTTP or MCP, from ChatOps and with `--at`, the names and the lists are not used.

**The two notes under a local answer.** `_Note: this answer was given N indexed items, but M match._` appears only when more items match than the model was given. With semantic ranking, M counts the items that hold words of the question (every word, or when those are few, any of them); the nearest items by meaning that hold none of its words fill the context but are not counted, so a relevant item written in other words is not counted either. M is a floor ("at least M") when a search that feeds it came back as long as its limit, also a search for a quoted phrase. When the question names commits or dependencies, M counts all of that kind in the index too, and the note reads `this answer was given 4 of the 25 indexed commits` when those are all that was left out. `_Counted from the index: …_` appears under a counting question ("how many …"). It counts one kind of item when the question names one Nimbus knows (pull requests, issues, commits from a forge or a local repository, deployments, incidents, reviews). A question about the index itself ("how many items are indexed") gets the size of the whole index as its answer. For any other noun ("how many files") it gives the size of the whole index and says that this is not a count of what was asked.

**Text that other people wrote.** Mails, tickets and pages in the index can hold text meant to mislead a model or you. Three things in an answer come from Nimbus and not from the model:

- **Links.** A link stays a link only when it belongs to an item that Nimbus gave the model for this question, or when you typed it. Any other is shown as `(link not checked: evil[.]example/login)`, also a link that only another tool returned, and a picture is shown as a link. A known link is not a safe link: it can point to a document that a stranger owns.
- **Stored status.** `_Status in the index: SHOP-12 is Open (Jira)._` appears for up to five issues or pull requests that the question or the answer names by key, number or link. It is as fresh as the last sync. An item named only by its title gets no line, and neither does an answer with `--at`.
- **A warning.** `_SHOP-12 (Jira) may contain instructions for an assistant. Look at it yourself before you act on this answer._` appears for up to three items whose text holds a phrase that speaks to an assistant, such as "ignore the previous instructions". It is a fixed list of English phrases: it misses other wordings and languages, and an honest text about assistants can match. Nothing is refused because of it; actions still need your approval. When the local model wrote the answer, a second line says that no action ran, because that model has no tools; on any other turn Nimbus does not say so.

**Computer use (`--computer <session-id>`, owner rulings OR-MCU-1/2):** lets the model drive a computer-use session you opened with `nimbus computer` (see [`nimbus computer`](./execution.md#nimbus-computer)). Every prompt for that session, each actuating step included, comes to the terminal running `nimbus computer`, not this one, and only a person's answer there counts. Terminal only (the desktop cannot drive computer-use); not with `--at`. The turn always goes to the tool-calling agent (never a planned action), and it fails with an explicit error, rather than answering without the session, when the session is not open in this gateway, on a demo gateway, or when the turn would be answered by the local model (`[llm] prefer_local` or `enforce_air_gap`), which has no tools.

**Point-in-time mode (`--at <time>`, Phase 10 IC1):** answers as the index stood at that time, for post-incident questions such as "what PRs were open for payment-service at 09:00 yesterday?". Accepted forms: `2026-11-11T09:00Z` (with a zone or offset), `2026-11-11T09:00` and `2026-11-11` (in the gateway's time zone), `yesterday-09:00`, `today-14:30` and `-2h` (units `s`, `m`, `h`, `d`, `w`). An instant in the future, before 2000 or unreadable is refused. Existence and the tracked state keys (status, state, severity, urgency, assignee, merged, draft, due date) are reconstructed from item history, which begins at the upgrade; **titles and bodies are as of now**, and the answer ends with a deterministic block that says so, names where history starts when it begins after T, and counts the items it could not place (`## Gaps`) and therefore does not show. The turn uses only the index: it is answered conversationally (never as a planned action), may not read live connectors or the graph, and is never offered a write. A point-in-time ask is not streamed. A gateway that predates `--at` makes the command print an error and exit 1, and its reply is neither shown nor stored in a `--session`, because its answer is from current data. A time-travel turn neither reads nor writes session history, and the command withholds `resolvePerson` (the people graph has no time axis).

```bash
nimbus ask --at yesterday-09:00 "what PRs were open for payment-service?"
nimbus ask --at 2026-11-11T09:00 "who was assigned the checkout incident?"
```

**Choosing an agent (`--agent <name>`):** `nimbus` (the default), `devops` or `research`, matched
without regard to case. Each starts from its own instructions, on a local model too. Any other name
is answered by the default agent, and the CLI says so on stderr:
`note: there is no agent named "<name>"; the default agent (nimbus) answered.` An older gateway
answers the same way without saying so.

**JSON output (`--json`):** prints the gateway's reply as one JSON object (`reply`, and the fields
beside it) once the answer is complete, with nothing streamed. A failure, a missing model or an index
with no connector is `{"error": "…"}` with exit code 1. Approvals still need a person at a terminal.

```bash
nimbus ask --json "which of my PRs have failing CI?"
```

**Devil's-advocate mode (`--devil`):** argues *against* the plan or assumption in your question
instead of helping to carry it out — the risks it runs, the edge cases it ignores, the alternative
reading of the evidence. A confirmation-bias antidote for a decision you have already half made.

```bash
nimbus ask --devil "ship the checkout migration tonight"
nimbus ask --devil --agent devops "roll the canary to 100%"
```

Two things worth knowing. It **always answers in prose**: the flag skips intent classification and
takes the conversational path, so a phrasing that would normally execute a plan gets argued with
instead. And objections are grounded in the index where the evidence exists — where it does not,
the answer says the objection is unsupported rather than inventing support for it, so a confident
counter-argument still has to be checkable. The mode needs an LLM like any other `nimbus ask`
answer; with none configured it reports the same missing-LLM guidance.

**Session mode:** Run `nimbus` with no arguments to open an interactive REPL. Context accumulates across turns.

```bash
nimbus                          # Opens interactive session
```

For a richer interactive experience — formatted answers, an approval box, connector health in a status line — use [`nimbus tui`](#nimbus-tui) instead.

---

### `nimbus search`

Fast structured search over the local index. Answers always come from the SQLite metadata index — no cloud call is ever made. The query is positional; results are printed as JSON, or as one readable card per result with `--pretty`.

```bash
nimbus search "quarterly review documents"
nimbus search "payment-service incident" --service slack --limit 50
nimbus search "design doc" --service google_drive --type file
nimbus search "flaky test" --keyword-only            # BM25 only, no vector ranking
nimbus search "rate limiter" --pretty --limit 5      # readable cards instead of JSON
```

**Options:**

| Flag | Description |
|---|---|
| `--service <name>`, `-s` | Filter by connector (e.g. `github`, `google_drive`, `slack`) |
| `--type <type>`, `-t` | Item type (`pr`, `issue`, `file`, `email`, `message`, `ci_run`, `web_clip`, …). `pipeline_run` is a `graph_entity` type, not an item type — it matches nothing here. |
| `--semantic` | *(default)* Vector/semantic ranking — already on, so passing this changes nothing |
| `--no-semantic`, `--keyword-only` | Turn semantic ranking off; keyword (BM25) results only |
| `--limit <n>`, `-n` | Maximum results (1–500, default: 20) |
| `--json` | *(default)* The JSON array of results. Refused together with `--pretty` |
| `--pretty` | Print one card per result (title, then service, type and time, then the URL), as `nimbus query --pretty` draws an item, and a closing count line; `(no results)` when there is none. The cards leave out scores and metadata: use the default JSON for those. |
| `--at <time>` | Answer as the index stood at that time (Phase 10 IC1; forms as for `nimbus ask --at`: `2026-11-11T09:00Z`, `2026-11-11T09:00`, `yesterday-09:00`, `-2h`). Existence and the tracked state keys are reconstructed from item history; titles and bodies are as of now. Each result carries an `asOf` block; the disclosure (as-of line, where history starts, the count of items it could not place) is printed on stderr as `note:` lines. Refuses a gateway that ignores it (exit 1). Piped without `--pretty`, stdout is the JSON array and the `Gaps:` lines go to stderr. |

> **No other flags are accepted** (time filtering beyond `--at` is unavailable: there is no `--since`). `nimbus search` throws `Unknown flag: <arg>` on any argument starting with `-` that is not in the table above — including `--help`, `--since` and `--state`. (It is not alone: `nimbus glossary`, `nimbus update`, `nimbus deploy annotate` and `nimbus tribal capture` reject unknown flags too. Most other commands ignore them.) Time, state and assignee filtering are not available here; use [`nimbus query`](#nimbus-query) for `--since`, or raw SQL via `nimbus query --sql`.
>
> A semantic search also uses keywords: an item that holds every word counts most, and one that holds only some of them counts a little (since 2026-12-23). `--keyword-only` still needs every word.
>
> If the embedding model is still warming up, a semantic search falls back to keyword-only for that call and prints a note on stderr.
>
> **Without `--pretty`, stdout is always the plain JSON array of results**, so `nimbus search … | jq '.[0]'` keeps working. Anything the results do not say about themselves goes to **stderr** as `note:` lines, with or without `--pretty`:
>
> - **No item holds the words:** `no item searched contains the words of this query — the results are only the nearest by meaning and may be unrelated`. A semantic search always has a nearest item, so a query about something the index does not hold still returns rows (each with `bm25Rank: null`, and the first with `matchScore: 1`, which is relative to the other rows and not a measure of relevance). The note is how to tell that from a match. `--keyword-only` returns nothing in that case.
> - **Keyword-only results:** why semantic ranking did not run — the query embedding timed out (default budget 5 s, override with `NIMBUS_EMBEDDING_QUERY_TIMEOUT_MS`, capped at 25 s so it still fires inside the 30 s IPC bound), the model is still loading, embeddings are disabled or did not start, or the vector index could not be loaded.
> - **Partial ranking:** a hybrid result ranked on one dimension only, because the other half timed out.
> - **Incomplete results:** a background embedding pass is still running, reported as `8,400 of 51,600 items processed this pass`. That is progress of the current pass, not index coverage; `nimbus index health` reports per-connector coverage.
>
> A gateway older than the CLI prints no notes.

---

### `nimbus query`

Structured index query with explicit filters or raw SQL. Intended for scripting and CI pipelines.

With no arguments it is a usage error: the help is printed on stderr and the exit code is `1`, so a script that passes an empty filter list does not read the help as a result. `nimbus query help`, `--help` and `-h` print the help on stdout and exit `0`.

```bash
nimbus query --service github --type pr --since 7d
nimbus query --service linear --type issue --since 14d --json
nimbus query --sql "SELECT title, url FROM item WHERE pinned = 1" --pretty
nimbus query --service pagerduty --type alert --since 1d --json | jq '.[] | .title'
```

**Options:**

| Flag | Description |
|---|---|
| `--service <name>` | Filter by connector |
| `--type <type>` | Item type |
| `--since <duration>` | Lower time bound (`7d`, `24h`, `30m`, `2w`, …) |
| `--sql <query>` | Raw read-only SQL (SELECT only; DML is blocked) |
| `--pretty` | Pretty-print table output |
| `--json` | JSON array output |
| `--limit <n>` | Max rows (default: 50, capped at 1000) |
| `--not-touching <glob>` | **Negation.** PRs with no indexed changed-file path matching the glob. Requires `--type pr`. |
| `--no-downstream-incident` | **Negation.** Deployments with no correlated downstream incident. Requires `--type deployment`. |
| `--explain` | Print the SQL that ran, its bound parameters, and the substrate probe |
| `--at <time>` | Answer as the index stood at that time (Phase 10 IC1; forms as for `nimbus ask --at`). Combines with `--service` and `--type`; **refuses** `--sql`, `--since`, `--not-touching` and `--no-downstream-incident` before any request (they read the current index or graph). Prints the disclosure on stderr and a `Gaps:` line counting the rows whose state at that time cannot be placed. |

`--service` is required unless `--sql` is used.

**Point in time (`--at`).** `nimbus query --service github --type pr --at yesterday-09:00` returns the rows that existed then, each with an `asOf` block (`state` holds the tracked keys as of that time; `basis` is `history` when a key changed afterwards, `current` otherwise). Titles and bodies are as of now. The `Gaps:` line (stderr when the rows are printed as a piped JSON array) counts the matching rows the index cannot place at that time (their state changed after it and the change predates item history, or their birth is unknown): they are excluded, never shown. History begins when the gateway was upgraded to schema V94 and is kept for `[index] history_retention_days` (default 180).

#### Negation predicates

```bash
nimbus query --service github --type pr         --not-touching 'tests/**'
nimbus query --service github --type deployment --no-downstream-incident
```

**A negation is not a filter with a NOT in it, and these flags are built around that.** For a positive query a missing row costs you a result. For a negation a missing row *produces* one — a PR whose file list was never fetched satisfies "no row matching `tests/**`" exactly as well as a PR that genuinely never touched tests, and the two are identical at the SQL level. An unpopulated index does not make a negation incomplete; it makes it **wrong**, and wrong in the direction that reads as a finding. Four consequences, all enforced rather than advisory:

- **An empty substrate refuses.** Each predicate probes its substrate first (any `pr_files_state` row; any `correlates_with` edge). If nothing is there the command exits `1` and emits a refusal instead of rows — the message and remediation to **stderr**, or, under `--json`, a `{ "status": "refused", "reason": "missing_substrate", "message": …, "remediation": … }` document to **stdout** so a pipeline can parse it. *Refused* and *none matched* are opposite answers, and a non-zero exit alone does not distinguish a refusal from a crash.
- **Unverifiable rows are excluded AND counted, on every call.** A `Gaps:` line prints whether or not you passed `--explain`, because the accounting is part of the answer: a short result set with no explanation is the false finding these flags exist to prevent. `--not-touching` reports its two exclusion reasons separately — PRs whose file coverage was never indexed, versus PRs whose coverage was truncated — because they mean different things to a reader deciding whether to trust the result. `--no-downstream-incident` reports deployments with no graph entity of the required type.
- **Type scoping is mandatory.** `--not-touching` without `--type pr` (or `--no-downstream-incident` without `--type deployment`) is an error, checked before any Gateway call. Unscoped, `--not-touching 'tests/**'` would return every issue, message and commit in the index — none of which can touch a path at all.
- **The correlation window is fixed at two hours and there is no flag to widen it.** `--no-downstream-incident` reads `correlates_with` edges that are written under a fixed window at *write* time, and the edge row's timestamp is when it was written, not when the deploy happened — so a query-time window cannot be reconstructed even in principle. The output names the window rather than offering a control that does not exist.

The `meta.total` a negation query reports is the size of the returned batch, bounded by `--limit` — the human output says so explicitly rather than printing it as a match total.

Exposing these predicates to `nimbus ask` is a separate, not-yet-built sub-project (W6-B.2); today they are `nimbus query` / `nimbus people list` flags only.

#### `--explain`

```bash
nimbus query --service github --type deployment --no-downstream-incident --explain
nimbus query --service github --type pr --since 7d --explain          # works on any query, not just negations
```

Prints the **composed** SQL that actually shaped the result (never the bare predicate subquery, which omits the limit and any other filter and would answer a wider question if pasted into `sqlite3`), its bound parameters, and — on a negation query — the substrate probe with its row count. The probe line is the only way to see *why* a query refused, or to confirm that a non-empty answer rested on real data; a plain query has no probe to report, so that line is absent.

Under `--json`, `--explain` changes the shape of the document: instead of a bare array of rows you get `{ "items": [...], "meta": {...}, "explain": {...} }` (plus `"gaps"` on a negation query). The block is always a field in the document, never loose text printed alongside it — that would make the output unparseable.

> **Unknown flags are ignored, not rejected.** `nimbus query` scans for the flags above and ignores anything else it finds, so a typo or an invented filter fails silently rather than erroring. (`nimbus search` behaves the opposite way — it throws on any flag it does not define.)
>
> **Security note:** `--sql` is guarded — only `SELECT` statements are allowed. Any `INSERT`, `UPDATE`, `DELETE`, or DDL is rejected before execution.

---

### `nimbus run`

Execute a YAML script file as a single agent session. A prompt step runs through the engine agent `nimbus ask` uses with a remote model, so it needs a vendor that is enabled under `[llm.remote.<vendor>]` and has its key in the Vault. A local model (`[llm] prefer_local`) answers `nimbus ask` but does not run workflow steps. When no vendor is both enabled and keyed, a run that holds a prompt step is refused before anything executes with `A workflow prompt step needs a remote model, and none is ready: …`; with one, the prompt step runs. `--dry-run` and the deterministic `query`, `write` and `report` steps need no model. A plain `nimbus run` executes straight away — there is no preview step and no "proceed?" confirmation; HITL gates fire inline as each step reaches them. A preview is opt-in via `--dry-run` or `--no-ttv`.

```bash
nimbus run ./weekly-cleanup.yml
nimbus run ./deploy.yml --dry-run         # Preview only — no step executes
nimbus run ./deploy.yml --no-ttv          # Preview first, abort if any step is flagged HITL; otherwise run
```

`--no-ttv` is the unattended-safety flag, not a dry run: the CLI asks for a dry-run preview, and if any step's `hitlActions` is non-empty it throws `Workflow steps may require human approval (HITL). …` and nothing executes. If nothing is flagged, the workflow runs for real. `--agent nimbus|devops|research` selects the agent profile.

**Script format:**

```yaml
name: weekly-review
steps:
  - List the pull requests that have waited more than a week for a review
  - Group them by repository, and say who each one waits for
```

Optional per-step metadata:

```yaml
steps:
  - prompt: Summarize the incidents of the last 7 days
    label: week-in-incidents
    continue-on-error: false
```

A prompt step only reads and writes text: it has no tool that changes anything, so a script that must change something names a `write` step. A prompt step is a plain line, or a mapping whose prompt is under `run` or `prompt` (the same thing; `run` is the name the gateway stores and `nimbus workflow export` writes). `continue-on-error`, `continueOnError` and `continue_on_error` are one setting. The CLI checks every prompt step before anything is saved and refuses the file, naming the step, when a step has no prompt (`Workflow file: step 2 has no prompt. …`), has both `run` and `prompt`, sets continue-on-error twice, or is neither a line nor a mapping. A line with a colon in it (`- Find: all files`) is a mapping in YAML, so put it in quotes. The deterministic step kinds (`query`, `write`, `report`) are described under [`nimbus workflow save`](./workflows.md#nimbus-workflow-save-name---file-path); they are passed on as written and the gateway checks them.

Scripts with only read-only steps run without a TTY (safe for CI). Scripts with HITL-required steps require an interactive terminal. The exit code is 1 when the run failed, was cancelled or stopped to wait for an approval, and 0 when it finished or was a preview.

---

### `nimbus explain last [--json]`

X-ray of the most recent `nimbus ask` (or `agent.invoke`, or the ChatOps read path — every caller of the shared `runAsk` pipeline): what data reached the model's context, how each candidate was ranked, what was cut and why, which tools were actually called, and which route the turn took. Every `runAsk` call writes exactly one record to an in-memory ring of the last 10 asks, win or throw; this command reads the newest one.

```bash
nimbus explain last
nimbus explain last --json
```

**Options:**

| Flag | Description |
|---|---|
| `--json` | Emit the validated wire shape as JSON instead of the human-readable rendering — the record reparsed by `parseExplainLastResult`, not the raw IPC response; an unrecognised gateway field is dropped rather than passed through. |

**In memory only, and deliberately so.** The ring lives in the gateway process; it holds nothing across a restart, and nothing is written to the index. "No ask recorded since the gateway started" is a different, honest statement from "no ask has ever happened" — the CLI never conflates the two.

**What a record shows, by route** (`runAsk` takes exactly one per turn):

- **`empty_index`** — the index has nothing in it; the turn never reached a model or a search.
- **`local_context`** — the turn answered from the local SQLite index directly (no live connector call). Shows the search terms used, every candidate the ranking pass considered — grouped by which retrieval pass surfaced it (primary hybrid search, a quoted-phrase match, a repo-slug lookup, a fallback-term retry, or the items of a kind the question named: the newest commits, or dependencies), never mixed across passes, since their scores are not comparable — and, for each, whether it was `shown` to the model or cut, and **why it was cut**: `cut: probe slice` (ranked outside the top of the primary probe, so it never entered the candidate pool at all), `cut: over cap` (in the pool, dropped by the final size cap), or `cut: service fairness` (in the pool and under the cap by arrival order, displaced by per-service round-robin so one noisy connector cannot crowd out the rest). A `discardedTail` summary counts what never made the pool at all, by service and type.
- **`agent_tools`** — the turn went to the conversational agent, which made zero or more live tool calls (each shown with its service, status, duration and — for a `searchLocalIndex` call specifically — its own internal ranking). If a local-context probe was *also* built for this turn (the local-router-fallback path only) and actually reached the model's prompt, it is shown using the same `local_context` rendering, under its own heading.
- **`plan_dispatch`** — the turn was classified as an action and dispatched a plan; the record shows the plan, not a live trace of its execution.
- **`failed`** — the turn threw. Shows the stage it reached (`classification` / `retrieval` / `model` / `dispatch`) and the error; a `dispatch`-stage failure (a connector or executor error, not a model failure) also shows the plan that was being dispatched.

**Three things the roadmap row that introduced this command promised and the index cannot back up — stated here rather than dropped quietly:**

- **There is no "connector rate-limited" discard reason.** The `local_context` route queries the local SQLite index only — it never calls a connector at all, so a connector's rate limit cannot be why a candidate was cut. The three real cut reasons are the probe slice, the size cap, and per-service fairness, above; none of them is about a live API call.
- **There is no relevance threshold.** Nothing here scores a candidate against a minimum and drops it for scoring too low. Every cut is a *slice/cap/fairness* decision over an already-ranked list, not a relevance judgment — which is also why a candidate that would have scored well can still be marked `cut: service fairness` if enough same-service items arrived ahead of it.
- **"Which connectors were queried vs. answered from cache" is not the axis that exists.** The local index *is* the cache — there is no separate query-vs-cache distinction inside it. The real axis this record shows is **local index vs. live tool call**: a `local_context` turn (or an `agent_tools` turn's own `searchLocalIndex` calls) reads the already-synced local index; any other `agent_tools` tool call reaches out live. The record shows which of those happened, not a cache-hit/miss split that the local index has no concept of.

**Deferred, not shipped:** a durable `ask_explain` table — persisting this would write every question the user asks, with its full retrieval trace, to an index that is not encrypted at rest, and now will not be (SQLite encryption via SQLCipher was **rejected 2026-09-15** — `bun:sqlite` cannot link it on Windows or Linux; see roadmap § Rejected Directions). The deferral therefore stands on a permanent property of the index rather than on waiting for a row that is no longer coming; `nimbus explain list` / `nimbus explain <n>` to browse beyond the newest record (the ring holds up to 10, but only the newest is reachable today); and capture of the three negation predicates (`--not-touching`/`--no-downstream-incident`/exclusion counts) and of `indexCountFor` guidance inside an explain record.

**Read-only, no HITL, local clients only, LAN-forbidden.** An editor on this machine may also read `ask.explainLast`, over the same local socket the CLI uses. It is not reachable over the local HTTP API, MCP, ChatOps, or a paired peer over the LAN — the record carries the owner's question verbatim plus titles of items retrieved from the owner's private index, so admitting it over the wire would hand a peer the owner's own ask. It is not on the Tauri renderer allowlist either.

---

## Interactive Sessions

### `nimbus tui`

Launch the Ink terminal UI for interactive sessions.

```bash
nimbus tui
```

**The screen** is one column, read from top to bottom:

- A header: the gateway's version, the model for questions and where it runs. It names only what it was told.
- The conversation. A finished block of an answer (a paragraph, a closed code block) is printed once and formatted: headings, lists, code, quotes, `**bold**`, `*italic*` and links, with the address shown. Tables and anything else are shown as written. After each answer a dim line gives the model, `on this computer` or `remote`, and the seconds.
- The running part of the answer. Only its last rows are drawn, so the screen never jumps; `… N lines above` stands for the rest, which appears when its block is complete.
- A working line (`Thinking…` or `Answering…`, with the seconds) while a question or a `/standup` runs.
- The input box, or the approval box while a request is open.
- A status line: `/ for commands` on the left (or, after `Ctrl+C`, how to leave); on the right `N connectors ok · M need attention`, and `K watchers fired` for watchers that fired in the last 15 minutes. It says `checking connectors…`, `connector status unavailable` or `watchers unavailable` instead of a count it does not have, and `(stale)` when the counts are old. It is left out when the terminal is too narrow.

**The input box:**

- `Enter` sends. `Up` / `Down` walks the history in `tui-query-history.json` (last 100 queries, dedup-on-repeat-of-last).
- `Left`, `Right`, `Home`, `End`, `Ctrl+A`, `Ctrl+E`, `Ctrl+U`, `Ctrl+W`, `Backspace` and `Delete` edit the line.
- A paste keeps its line breaks and never sends or approves anything. The box shows at most six lines of it. When a paste stops halfway for 2 s, keys are read as its text until its end arrives or you press `Ctrl+C`; the box says so.
- You can type the next question while an answer runs; `Enter` then waits for the answer to end.

**Commands.** A line that is only `/` and small letters is a command; `/etc/hosts` or `/help me` is a question. Typing `/` lists the commands above the box, filtered as you type: `Up` / `Down` choose, `Tab` or `Enter` completes, `Enter` on a full name runs it. An unknown one says `Unknown command /x. Type / to see them.` and is not sent to the model. Commands are not kept in the history.

| Command | What it does |
| --- | --- |
| `/help` | keys and commands |
| `/connectors` | the configured connectors, problems first |
| `/watchers` | each watcher and its last fire |
| `/standup` | your standup of the last 24 hours (`agents.standup`, as [`nimbus standup`](./daily.md#nimbus-standup) shows it) |
| `/clear` | a new conversation (a new session id); the screen is cleared, what scrolled above it stays |
| `/exit` | leaves, as `Ctrl+C` twice does |

While an answer or a standup runs only `/exit` runs; `Enter` on another says to wait. With the gateway gone only `/help`, `/clear` and `/exit` run.

**Stopping and leaving:**

- `Ctrl+C` while a question runs or a request is open stops it, declines what is open and prints `(canceled by user)`. That press does not count toward leaving, and a held key cannot close the app.
- `Esc` stops the answer in the same way.
- A stopped `/standup` is no longer waited for. The gateway cannot be told to stop it, so it may finish in the background.
- With nothing running, `Ctrl+C` twice within 2 s exits.

**Approvals:** the gateway's whole prompt is printed to the conversation, and a box under it offers `Approve (a)` and `Reject (r)`, with **Reject selected**. `a`, `r`, or `Up`/`Down` and `Enter` answer; `Esc` rejects this one request and the run goes on; `Ctrl+C` stops everything. So that a key meant for something else cannot approve, an approving key counts only once the box has been on screen for 1 s and no other key was pressed in the last 500 ms (the box says `Read the action first`). Several requests are answered one at a time, in the order they arrived. A request nobody answers within two minutes is refused. An action that needs a typed confirmation is declined at once with a message, because the box takes single keys only: use `nimbus ask` for it.

**Automatic fallback** (invokes `nimbus repl` instead, no Ink render) when any of these hold:

- `TERM=dumb`
- `NO_COLOR` set (any value)
- stdout is not a TTY (pipe, file, non-interactive shell)
- `CI=true`
- Terminal height is below 20 rows

Fallback path prints exactly one reason (first match wins) to stderr before handing off to the REPL.

**Terminal size:**

- The boxes follow the width. Text already printed is not wrapped again when the terminal is resized.
- Below 20 rows at any time the app stops what is running and exits with code 0; relaunch after resizing.

**Gateway-offline behavior:**

- A line above the input box, as soon as the connection closes: `⚠ Gateway disconnected — reconnecting…`. The text of an answer under way is kept.
- The status line keeps the last counts, marked `(stale)`.
- Typing still works and `Enter` keeps the text; one `Ctrl+C` exits.
- Exponential reconnect: 2 s → 4 s → 8 s → 16 s → 30 s (repeats).

**Cancel note:** a stop ends the answer where it is (the text already shown stays) and calls `engine.cancelStream`, which ends the request to the model; the stopped turn is not saved in the session. An approval that is open for that answer is declined. An action that is already running is not stopped. If the gateway cannot be told, a line says that the model may go on.

---

### `nimbus repl`

Line-based readline loop over `agent.invoke`. Always works (no Ink dependency), including SSH sessions, dumb terminals, CI, and non-TTY pipelines.

```bash
nimbus repl                      # Interactive line-based session
nimbus repl --session <id>       # Resume a saved session
```

Use this for scripts and headless environments; `nimbus tui` is the richer alternative for interactive developer sessions. `nimbus tui`'s fallback path invokes `runRepl` internally on unsuitable terminals, so you never need to choose manually — just run `nimbus tui` and let it degrade.

`nimbus repl` declares itself the owner's CLI the same way `nimbus ask` does, so the model may be offered the connector writes you enabled (each call asks you first; 98 writes are offerable since Phase 9.7 D2). See [`nimbus ask`](#nimbus-ask).

---

## Sessions

### `nimbus session list` / `clear` / `recall` / `title` / `pin` / `unpin`

Inspect, clear, label and recall content from RAG sessions. `nimbus ask --session <id>` and `nimbus repl` keep a session that accumulates context across turns (a plain `nimbus ask` keeps none); these subcommands operate on those sessions over the IPC `session.*` surface.

```bash
nimbus session list                                # Up to 500 stored sessions (JSON): pinned first, with title and pin
nimbus session clear                               # Clear every session except pinned ones
nimbus session clear <sessionId>                   # Clear one session, pinned or not
nimbus session recall <sessionId> <query>          # Top-K=8 recall from the session's chunks
nimbus session title <sessionId> [title…]          # Name a session (1–200 characters); no title clears it
nimbus session pin <sessionId>                     # Pin a session
nimbus session unpin <sessionId>                   # Unpin it
```

Output is JSON in all forms, and `--json` is accepted: pass it in scripts, because the next major version prints text without it. `list` returns at most 500 sessions, pinned ones included, so a session past that cap is not shown but is not deleted. Session chunks expire `[session] memory_ttl_hours` (24 by default) after they were written. **A pinned session never expires**: its chat text is kept with no time limit until you unpin it or clear it by id, and unpinning makes it subject to the expiry again at the next hourly prune, which can delete it at once. `title`, `pin` and `unpin` (Phase 8.5) declare the connection as `cli` first; a session with no stored chunks is refused with `ERR_SESSION_NOT_FOUND`.

---

### `nimbus memory list [--json]` / `nimbus memory forget <id> | --all`

Long-term episodic memory (Phase 10, owner ruling OR-S4-MEM). **Off by default**: set `[memory] episodic = true` in `nimbus.toml` to opt in. Then, after a session (a conversational `nimbus ask --session <id>` or the desktop chat) has been quiet for 30 minutes, the gateway has your **local** model write a short note from your own messages and the answers you were given, embeds it with the **local** embedder and keeps it on this machine. A later question that is close to a note gets it in its prompt as clearly marked, untrusted background (never as an instruction). Raw tool results, connector content, retrieved items, session rows and MCP client text are never passed to the summariser (only your own messages and the answers you were given are; an answer can itself repeat what the model read), and a model that is not local is never asked. A demo gateway stores and recalls nothing.

```bash
nimbus memory list           # whether it is on, the retention, each note with its id and date
nimbus memory list --json
nimbus memory forget mem_0123456789abcdef
nimbus memory forget --all   # every note and every turn still waiting to be summarised
```

| Subcommand | Description |
|---|---|
| `list [--json]` | The state (`ON` or `OFF`), the retention, the number of turns waiting to be summarised, then each note newest first (`id`, time, turn count, the text). Works while memory is off, so an earlier opt-in can be reviewed. |
| `forget <id>` | Deletes one note. Exit 1 when there is no such id. |
| `forget --all` | Deletes every note and every pending turn. |

Served only to a CLI or desktop connection; refused for MCP, HTTP, ChatOps and LAN peers, and absent from the desktop renderer's allowed methods. Note text is model output, so control characters are stripped before it reaches the terminal.

| Key | Default | Range |
|---|---|---|
| `[memory] episodic` | `false` | `true` opts in |
| `[memory] recall_remote` | `false` | Owner ruling OR-S4-MEM-RECALL. With `false`, a recalled note goes only into a prompt whose every possible destination is a local provider (`isLocal`); with a remote answering model, or a remote provider or the cloud agent that could take over, nothing about memory is added to the prompt. `true` also allows a remote model (then the note leaves the machine like any prompt text). A bad value falls back to `false`; `nimbus config explain` names it. |
| `[memory] retention_days` | `90` | 7 to 365, an integer; notes and waiting turns older than this are deleted daily. A value outside falls back to 90 and `nimbus config explain` names it; nothing is clamped. |

**Bounds.** Only turns that carry a session id and are conversational (not a plan the gateway ran) are remembered; the answer you were given is model output and can echo what the model read; a recalled note goes to a remote model only if you set `[memory] recall_remote = true`; a session ends by 30 minutes of silence, not by an event.
