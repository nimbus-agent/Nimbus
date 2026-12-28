# The web clipper

Pair a browser, set what it may send, and manage saved pages. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

> The browser extension that pairs with these commands ships from its own repo,
> [nimbus-agent/nimbus-web-clipper](https://github.com/nimbus-agent/nimbus-web-clipper)
> (Chrome + Firefox, MV3). The `nimbus clip …` commands below manage the gateway-side
> pairing tokens it uses.

## `nimbus clip pair [--label <device>] [--scopes <a,b>]`

Open a browser-extension pairing session and print the one-time code **plus the gateway URL** to enter in the extension's Options page. The code expires after 2 minutes. `--label` gives the paired device a human-readable name; if omitted the gateway assigns one.

`--scopes` sets what the minted token is allowed to reach. It takes a comma-separated list drawn
from ten names:

| Scope | Unlocks |
|---|---|
| `clip` | `POST /v1/clips` (save a clip) and `POST /v1/clips/related` (related-items read) |
| `briefs` | The research-briefs write routes (`POST /v1/briefs`, `.../sources`, `.../run`, `.../save`) and `GET /v1/briefs/*` |
| `agents` | The browser-reachable agent-invocation route: `POST /v1/agents/{agent}`, `GET /v1/agents/runs/{id}`, `GET /v1/agents` |
| `resolve` | The local reads: `GET /v1/items/resolve` (resolve-by-URL; for a page you clipped, also the clip's tags), `GET /v1/items/resolve-file` (resolve a forge file coordinate to a local checkout path), `GET /v1/items/resolve-ids` (resolve item ids back to their references), and `GET /v1/services/resolve` (resolve a repo URN to the configured service that claims it — the only one of the four that reads `nimbus.toml` rather than the index) |
| `fetch` | The targeted fetch-on-miss write: `POST /v1/items/fetch` — makes an outbound request through a configured connector, so it is a separate scope from `resolve`'s purely local reads |
| `egress` | The egress-ledger reads: `GET /v1/egress`, `GET /v1/egress/head`, `GET /v1/egress/verify`, `GET /v1/egress/prove` |
| `data` | The index's raw rows: `GET /v1/items`, `GET /v1/items/:id`, `GET /v1/people`, `GET /v1/people/:id`, and `GET /v1/audit` (public until 2026-10-19; never granted to an older token automatically) |
| `prereview` | `POST /v1/prereview`: the PR pre-review, which quotes your own past review text (Phase 8 S3; never granted to an older token automatically) |
| `pdf` | `POST /v1/clips/pdf`: clip a PDF by URL. The gateway downloads the PDF itself (public `https` hosts, plus any private host you list under `[clips] pdf_hosts`), so it is a separate scope from `clip`; never granted to an older token automatically |
| `incidents` | `GET /v1/incidents?url=`: the assembled incident record behind an alert page. A narrow scope of its own, so a client that reads alerts does not also reach every item body, person and audit row (it left `data` on 2026-12-13; never granted to an older token automatically) |

If `--scopes` is omitted, the minted token is granted `clip,briefs` — the two surfaces that shipped
before scopes existed. **A client paired before this change holds exactly `clip,briefs` and gains
nothing new automatically** — its token was minted (or is read back) as a bare string, which parses
as that same pair. Use `nimbus clip scopes` (below) to grant it more without re-pairing.

The scope set you pass here is what actually gets minted: it is recorded on the pairing window at
the moment you run this command and is not something the browser extension can influence when it
redeems the code.

The printed URL is the gateway's loopback HTTP origin (`http://127.0.0.1:<port>`), derived from `NIMBUS_HTTP_PORT`. If the gateway is running without the HTTP surface, the command instead warns you to restart it with `nimbus serve --port 7474` — without that surface the extension has nothing to reach.

```bash
nimbus clip pair
nimbus clip pair --label work-chrome
nimbus clip pair --label work-chrome --scopes clip,briefs
```

```text
Pairing "work-chrome" — in the browser extension's Options page, enter:
  Gateway URL:  http://127.0.0.1:7474
  Pairing code: 429040
Enter it within 2 minutes.
```

---

## `nimbus clip scopes <label> --set <a,b>`

Change a paired client's scopes in place — no re-pairing, no new token. `<label>` must match an
existing paired device (see `nimbus clip status`); `--set` takes the same comma-separated scope list
as `pair --scopes` above and replaces the label's scope set entirely (it is not additive).

This is how a client paired before scopes existed picks up `agents`/`resolve`/`fetch` once a route
consumes them, or how you narrow an over-broad grant without disrupting the device's existing token.
The scopes are `clip`, `briefs`, `agents`, `resolve`, `fetch`, `egress`, `data`, `prereview`, `incidents` and `pdf`
(`POST /v1/prereview`, `GET /v1/incidents` and `POST /v1/clips/pdf`; none is granted to a legacy token).

```bash
nimbus clip scopes work-chrome --set clip,briefs,agents
```

```text
Scopes for "work-chrome" are now: clip,briefs,agents
```

To let a paired browser clip PDFs, add `pdf` to the set: `nimbus clip scopes work-chrome --set clip,briefs,pdf`.

---

## PDF clips (`POST /v1/clips/pdf`, `[clips] pdf_hosts`)

A browser cannot hand the gateway the bytes of the PDF it is showing, so the extension sends the PDF's
URL and the **gateway downloads it**, extracts its text in a sandboxed one-shot child (no network, no
writes, 20 s, 500 pages, 512 KiB of output) and stores it as a web clip, the same item a page clip of
that URL would be. The client needs the `pdf` scope (above). Every hop of the download appends one
`clip_fetch` row to the egress ledger before the request is made (`nimbus egress`; invariant `I65`). The
download sends no cookies or credentials, so a PDF behind a sign-in fails as `auth_required`.

By default only public `https` hosts are reachable. To clip a PDF on a private-network host, list it:

```toml
[clips]
pdf_hosts = ["docs.intranet.example", "wiki.corp.example:8443", "10.20.0.5", "[fd00::12]"]
```

- **Matching.** A listed host may be reached over `http` or `https` and may resolve to private
  addresses, but never to loopback, unspecified, link-local, multicast or zone-scoped ones. An entry with
  no port allows the scheme's default port; `host:8443` allows port 8443 only. A host you did not list
  may only be reached on port 443 and must resolve to public addresses only. A redirect from a public
  URL into a listed private host is refused.
- **Normalisation.** Each entry is lower-cased, punycoded and stripped of one trailing dot; IPv6
  brackets are removed for matching; an explicit port is kept as written.
- **Rejected entries.** An entry with a path, query or fragment, userinfo, a wildcard, a bad port or an
  empty host is dropped, and so is an IPv4 literal not written in dotted-decimal form, a public IP
  literal (it needs no listing) and a local IP literal (it can never be listed). The rest of the list
  is kept, and `nimbus config explain clips` says what was dropped.
- **Limit.** At most 64 entries, on one line. A longer list, a multi-line array, or one that is not a
  list of double-quoted strings is ignored whole, and the gateway log says why once per edit.
  `pdf_hosts = []` is an empty list.
- **When edits apply.** The list is read on every request, so an edit to `nimbus.toml` applies to the
  next clip with no restart.
- **Proxies.** A gateway started with `HTTP_PROXY`, `HTTPS_PROXY` or `ALL_PROXY` (or the lower-case
  forms) set cannot clip PDFs (`503 proxy_configured`): a proxy resolves the name itself, so the
  address check would prove nothing.

Failures carry a stable `{ "error": … }` code. The gateway never returns an upstream status or detail.

| Status | `error` | Meaning |
|---|---|---|
| 200 | none | Stored: `{ id, status, pages, truncated }` |
| 400 | `invalid_request` (with `field`) / `invalid_body` | A field is missing or malformed / the body could not be read |
| 401 / 403 | (shared) | Unrecognised token / a token without the `pdf` scope (the gap names `pdf`) |
| 403 | `host_not_allowed` | The scheme, userinfo, port, host list or resolved address refused the URL; `host` is named for the requested URL (when it has one, unlike `file:` or `mailto:`), not for a redirect hop |
| 413 | `too_large` | The PDF is over 10 MiB |
| 422 | `not_pdf` | The response is not a PDF (content type or `%PDF-` header), for example a sign-in page |
| 422 | `no_text` | The PDF has no text layer (a scan) |
| 422 | `extract_failed` | Encrypted, corrupt, timed out, or the extractor's output was refused |
| 429 | `rate_limited` | More than 6 requests a minute on this token; a refused address counts, so a token cannot probe hosts |
| 429 | `busy` | Another PDF clip is running (one at a time across the gateway); `Retry-After: 5`, and it costs none of the token's 6 requests |
| 500 | `internal_error` | The ledger row could not be appended, so nothing was requested |
| 502 | `auth_required` | The server answered 401 or 403 |
| 502 | `fetch_failed` | DNS or TLS failure, a timeout, any other non-200 answer, or more than 5 redirects |
| 503 | `proxy_configured` | A proxy variable is set in the gateway's environment |
| 503 | `extract_unavailable` | The sandbox cannot confine the extractor on this machine |

---

## `nimbus clip list [--tag <t>] [--limit N] [--json]`

List saved web clips, newest first. `--tag` filters to clips carrying that exact tag
(matched in SQL, so `--limit` stays correct). `--limit` defaults to 50 (invalid values fall
back to the default). `--json` emits structured rows (`id, title, url, clippedAt, tags, mode,
wordCount`) for scripting.

```bash
nimbus clip list
nimbus clip list --tag rust --limit 20
nimbus clip list --json
```

---

## `nimbus clip delete <id|url>` / `nimbus clip delete --all [--yes]`

Delete clips. A `nimbus:` argument is treated as a clip ID (from `clip list`); anything else
is treated as a page URL and every clip from that page (the article plus any text selections)
is removed. `--all` clears every clip but is guarded: without `--yes` it only reports how many
would be deleted. Deleting a missing id/url is idempotent (`Deleted 0 clips.`).

```bash
nimbus clip delete https://blog.example.com/rust-async
nimbus clip delete nimbus:clip:abc123…
nimbus clip delete --all --yes
```

---

## `nimbus clip status`

List all paired browser devices (under a `Paired browsers (label, fingerprint, scopes):` heading) — shows each device's label, its token fingerprint (never the raw
token), and its granted scopes, plus whether research briefs are enabled.

```bash
nimbus clip status
```

```text
  work-chrome   3f9a1c2e...   clip,briefs
briefs: enabled
```

---

## `nimbus clip revoke <label|--all>`

Revoke a specific paired device's token by label, or revoke all paired devices with `--all`.

```bash
nimbus clip revoke work-chrome
nimbus clip revoke --all
```
