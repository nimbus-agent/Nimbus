# People

One person behind many accounts: list, search and link. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

Query the cross-service people graph. Resolves identities across GitHub, GitLab, Slack, Linear, Jira, Notion, and more without a network call.

## `nimbus people list [--unlinked] [--limit N] [--not-reviewed [--since 7d]] [--explain] [--json]`

List people in the graph. `--unlinked` restricts the output to identities that have not yet been merged into a person; `--limit N` caps the rows (default 100).

```bash
nimbus people list
nimbus people list --unlinked --limit 50
nimbus people list --not-reviewed --since 7d          # nobody with a review in the last 7 days
nimbus people list --not-reviewed --since 7d --json
```

**`--not-reviewed`** is the people-side negation predicate: people with no outgoing `reviewed` edge newer than the cutoff. Note the `list` — it is a subcommand, not decoration; `nimbus people --not-reviewed` exits with "Unknown people subcommand". It carries the same contract as the [`nimbus query` negation flags](./asking.md#negation-predicates), with one difference worth knowing:

- **`--since` here is a real window.** Unlike `--no-downstream-incident`'s fixed correlation window, this one filters the `reviewed` edges themselves, so it means what you expect. It is parsed by the same duration parser `nimbus query --since` uses, so `7d` / `24h` / `2w` behave identically across both commands. Omitting `--since` widens the predicate to "no `reviewed` edge ever" rather than silently narrowing to an unstated recent window.
- **The substrate probe is windowed by that same `--since`.** A global, all-time count of `reviewed` edges would pass on edges that are all older than your window — the exact state in which "nobody reviewed this week" and "nothing synced for this week" are indistinguishable. So the command refuses on that ambiguity (exit `1`, message to stderr, or a `missing_substrate` document to stdout under `--json`) instead of returning every graphed person as a false clean answer. Widening `--since`, or syncing a connector that populates PR review activity and running `nimbus index regraph`, is the remediation it prints.
- **People with no graph entity are excluded and counted.** The predicate joins through `graph_entity`, so a person who was never graphed cannot be evaluated; they are dropped (the fail-closed direction) and reported in the `Gaps:` line rather than silently vanishing from the count.

A plain `nimbus people list` still returns exactly what it always did — a bare array under `--json`. Only a `--not-reviewed` or `--explain` call returns the wrapped `{ people, gaps?, explain? }` document.

---

## `nimbus people search <query> [--limit N]`

Search the graph by name or handle. `--limit N` caps the rows (default 25).

```bash
nimbus people search elena
nimbus people search elena --limit 10
```

---

## `nimbus people get <id>`

Show the details for a single person.

```bash
nimbus people get person:abc123
```

---

## `nimbus people items <id> [--limit N]`

List the indexed items attributed to a person. `--limit N` caps the rows (default 50).

```bash
nimbus people items person:abc123
nimbus people items person:abc123 --limit 20
```

---

## `nimbus people link <id-a> <id-b>`

Merge two people: `id-b` is folded into `id-a` (`id-a` survives).

```bash
nimbus people link person:abc123 person:def456
```
