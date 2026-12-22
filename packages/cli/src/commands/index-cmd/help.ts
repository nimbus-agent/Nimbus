/** The `nimbus index` help text. */

export function printIndexHelp(): void {
  console.log(`nimbus index — local index maintenance (Gateway IPC)

Usage:
  nimbus index add <path>            register a local git repo as a blame/index root
  nimbus index list | remove <path>  list / unregister those roots (takes effect at next gateway start)

  nimbus index reembed --model <id>
                       [--item-type <key>]   ("service:type" exact, or "type" alone)
                       [--service <name>]
                       [--limit N]
                       [--batch-size N]      (default 100, clamped 1..256)
                       [--dry-run]
                       [--yes]               (required for non-dry runs)
                       [--json]
  nimbus index rebody [--service <name>]
                      [--type <t>]
                      [--limit N]
                      [--since <days>]      (connectors that opt in; others ignore it)
                      [--dry-run]
                      [--yes]               (required for non-dry runs)
                      [--json]
                       Re-fetch indexed depth — item bodies left as truncated legacy text, and
                       connector metadata (Jira/Linear status and dates) below the version the
                       service is required to carry. Clears the connector's sync watermark and
                       re-syncs from scratch — real outbound API traffic, potentially the WHOLE
                       account for a full-scan connector, not just the pending count shown.
                       --since widens the cold-start window past the connector's built-in 30
                       days, for connectors that opt in; others keep their own initial depth.
  nimbus index health [--stale-days N]   (default 7)
                      [--all]               (list connectors holding zero items)
                      [--json]
                       Index quality report: per-connector embedding coverage, stale connectors,
                       item types with sparse metadata, and an overall 0-100 confidence score.
                       Read-only. An empty index reports no score rather than zero.
  nimbus index regraph [--json]
                       Re-run the graph populator over every indexed item (backfills resolves/mentions/correlates_with)
                       Note: 'graphed' counts items that actually wrote graph rows, not items dispatched.

Models (v1):
  openai:text-embedding-3-small  (1536-dim; needs vault key openai.api_key)
  Xenova/all-MiniLM-L6-v2        (384-dim; local, no key required)

Exit codes:
  0  run completed (skips are reported but non-fatal); operator re-runs to retry skipped items
  1  fatal abort (vault key missing, unknown model, auth failure, gateway down)
`);
}
