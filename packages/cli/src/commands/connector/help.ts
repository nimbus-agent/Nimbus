import { FLAG_SIGN_IN_HELP } from "./sign-in-help.ts";

export function printConnectorHelp(): void {
  console.log(`nimbus connector — cloud connector registration and sync (Q2)

Usage:
  nimbus connector auth <service> [--port <n>] [--scopes a,b] [--token <pat>] [--api-base <url>] [--help]
  nimbus connector detect [--json] [--source gh|aws|kubectl|gcloud] [--replace] [--project <id>]   Reuse gh/aws/kubectl/gcloud logins you already have
  nimbus connector add --mcp <mcp_id> [--read <path>]... [--net <host[:port]>]... [--model] -- <command> [args...]
      Register a user MCP server (id must be mcp_*). --read/--net grant filesystem/network access;
      --model: offer this server's tools to the model in nimbus ask; each call still asks for approval.
      Example: nimbus connector add --mcp mcp_echo -- /abs/path/echo/dist/echo
  nimbus connector tools <mcp_id> [--json]                         List a user MCP server's tools
  nimbus connector call <mcp_id> <tool> [--input <json>] [--json]   Call one (asks for approval)
  nimbus connector list [--json]
  nimbus connector history <service> [--limit N]
  nimbus connector status <service> [--stats]
  nimbus connector sync <service> [--full | --force] [--no-wait]   Shows its progress until it ends
  nimbus connector pause <service>
  nimbus connector resume <service>
  nimbus connector set-interval <service> <duration>
  nimbus connector migrate list [--json]             Built-in connectors moving to a signed extension
  nimbus connector migrate accept <id>               Keep it: one approval at a terminal (no --yes)
  nimbus connector migrate decline <id>              Keep it off; items are kept
  nimbus connector migrate retry [--json]            Prepare failed and declined migrations again
  nimbus connector writes enable <service> [--wave 2|3|4]   Let the model propose this service's writes (asks you; each call still asks)
  nimbus connector writes enable <service> --door agent [--wave 2|3|4] [--approve <tool-id|prefix*>]
                                                Approve writes for outside agents (a person at a terminal only)
  nimbus connector writes enable mcp_<id> --door agent [--approve <tool> ...]
                                                Approve a user MCP server's tools for outside agents, by exact name
                                                (with no --approve: list the tools and their hashes, ask nothing)
  nimbus connector writes enable mcp_<id> --door model [--approve <tool> ...]
                                                Approve a user MCP server's new or changed tools for your own model
  nimbus connector writes disable <service> [--door agent]
  nimbus connector writes status [--json]
  nimbus connector remove <service> [--yes]         Irreversible; prompts unless --yes

Services (examples): google_drive, gmail, onedrive, outlook, teams, github, gitlab, linear, monday, azure_devops, jira, notion, confluence, jenkins, circleci, pagerduty, kubernetes

OAuth PKCE — set env vars before nimbus start, or run for setup steps:
  nimbus connector auth google_drive --help    (gmail, google_calendar)
  nimbus connector auth onedrive --help        (outlook, teams)
  nimbus connector auth slack --help
  nimbus connector auth notion --help

Env vars: NIMBUS_OAUTH_GOOGLE_CLIENT_ID, NIMBUS_OAUTH_GOOGLE_CLIENT_SECRET (Web OAuth clients only), NIMBUS_OAUTH_MICROSOFT_CLIENT_ID, NIMBUS_OAUTH_SLACK_CLIENT_ID,
  NIMBUS_OAUTH_NOTION_CLIENT_ID, NIMBUS_OAUTH_NOTION_CLIENT_SECRET
`);
  console.log("What a sign-in takes (for one service: nimbus connector auth <service> --help):\n");
  console.log(`${Object.values(FLAG_SIGN_IN_HELP).join("\n")}\n`);
  console.log(`Most other token / API-key connectors (stripe, vercel, elasticsearch, …) have no auth flow:
store their settings with \`nimbus vault set <service>.<key>\`, which prompts for the value (each write asks for approval).
\`nimbus connector auth <service>\` prints the exact keys for one of them.

Credentials are stored in the Vault only (never printed here).
`);
}
