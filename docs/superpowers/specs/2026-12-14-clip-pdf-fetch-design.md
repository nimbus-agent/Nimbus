# Clip a PDF by URL — gateway design

**Date:** 2026-12-14 · **Status:** draft for owner approval · **Client:** nimbus-web-clipper
(Nimbus Companion) — its own spec covers the browser side.

## Intent

The browser extension clips web pages by reading the page DOM. It cannot read a PDF: Chrome
renders PDFs in its own internal viewer and Firefox in a privileged pdf.js page, and neither lets
an extension inject a script. The only way to get the text is to download the file again — and
the extension is **loopback-only** by design: it talks to nothing but this gateway.

So the gateway downloads it. The extension sends the URL of the PDF the user has open; the gateway
fetches it under its existing SSRF guard, extracts the text, and stores it as a clip — the same
item a page clip of that URL would be. The download is an egress the owner can see in the ledger.

## Goals

- `POST /v1/clips/pdf` `{ url, tags?, capturedAt, title? }` → the PDF's text stored as a
  `nimbus:web_clip` (same identity rule as an `article` clip of that URL), replying like
  `POST /v1/clips` plus the page count.
- Public `https` PDFs work with no setup.
- Private-network and intranet hosts work only after the owner allow-lists the host on the
  gateway: `nimbus clip pdf-hosts add|remove|list`.
- Every download attempt is ledgered BEFORE dispatch (I29, fail-closed) under the caller's
  verified token label.
- A scanned PDF (no text layer), a login page instead of a PDF, a file too large, and a host not
  allowed each return a distinct, stable error the client can explain.

## Non-goals

- **Login-protected PDFs.** The gateway has no browser cookies; such a URL returns HTML (a login
  page) or 401/403 and fails as `not_pdf` / `fetch_failed`. The client falls back to a bookmark.
- OCR of scanned PDFs. `no_text` is the answer.
- Arbitrary URL fetch for any other content type. This route accepts only a PDF response.
- Images, figures or layout from the PDF. The body is plain text, as for every clip.

## Anti-goals

- Any caller reaching loopback, link-local, cloud metadata or RFC 1918 space without the owner
  having named that host.
- A malicious PDF hanging or exhausting the gateway (decompression bombs, millions of pages,
  pathological fonts).
- An egress the ledger does not show, or one attributed to a label the caller supplied.

## Constraints and existing parts

- **I13** — a new HTTP write route goes through `WRITE_ROUTE_ALLOWLIST` with bearer auth: the
  count becomes 15, and the I13 test, `audit:status-drift`, `docs/architecture.md`'s route table
  and SECURITY-INVARIANTS move with it (the `/nimbus-http-write-surface` playbook).
- **I29** — one egress row per attempt, appended before dispatch, failure aborts (fail-closed).
  `appendEgressEntry` is confined to `egress/*` (D22(b)): the route gets an injected closure.
- **I39** is the closest precedent (`multimodal/cloud-bytes.ts`): https only, every resolved
  address checked, redirects controlled, a response byte cap, resolution failure ledgered.
- `util/safe-fetch.ts` — `safeFetchFollowing` re-checks every redirect hop (≤ 5) against
  `isPrivateAddress`. It has no size cap, timeout or content-type check (callers add them), and a
  documented DNS-rebinding gap (no IP pinning) that this route inherits and states.
- Targeted fetch (`/v1/items/fetch`) only reaches configured connector hosts. **This is a new
  egress class**: an owner-triggered download from an arbitrary public host.
- Clip storage: `clips/clip-ingest.ts` `ingestClip`, body capped by `bodyCapForItemType`
  (16,384 characters for `nimbus:web_clip`), truncation recorded.
- Licence policy: MIT / ISC / 0BSD / Apache-2.0 / MPL-2.0 only. **`unpdf` (MIT)** — a thin
  wrapper over pdf.js that runs in Bun/Node with no canvas — is added **in this PR**, an owner-
  approved exception to the bulk-update rule (called out at the top of the PR description).

## Design

### The route — `POST /v1/clips/pdf`

- Scope **`pdf`** — new, NOT in `LEGACY_SCOPES`; added with
  `nimbus clip scopes <label> --set …,pdf`. A separate scope because it is the only clip route
  that makes the gateway reach out to the internet.
- Request body ≤ 8 KiB: `url` (string, ≤ 2,048), `capturedAt` (epoch ms, integer), optional
  `tags` (as `/v1/clips`), optional `title` (≤ 300; the tab title, used when the PDF has none).
- Its own rate-limit bucket `pdf`: **6 requests/min**. With the 25 MiB response cap that bounds
  download volume at 150 MiB/min per token (the "cap × rate" rule in `constants.ts`).

### The download

1. Parse `url`. Scheme `https`, or `http` **only** for an allow-listed host. No userinfo. Port any.
2. Host gate: if the URL host (lower-cased, exact match — no wildcards, as `fetch-host-boundary`)
   is on the owner's PDF host list, private addresses are permitted for it; otherwise every
   resolved address must pass `isPrivateAddress` (checked by `safeFetchFollowing`, every hop).
   A redirect to a different host is re-gated against the list. ≤ 5 hops.
3. Append the I29 row: class **`clip_fetch`** (new), `destination` = the URL host, `source_id` =
   the verified token label, `outcome` filled after. Append failure → 500, no request made.
4. `GET` with `Accept: application/pdf`, no cookies, no `Authorization`, a fixed `User-Agent`
   (`Nimbus/<version> (clip-pdf)`), **60 s** total timeout.
5. Refuse unless the response is 200 and either `Content-Type` is `application/pdf` or the first
   bytes are `%PDF-`. HTML (a login page) → `not_pdf`.
6. Byte cap **25 MiB**: refuse early on `Content-Length`, and abort mid-stream past it (the
   `cloud-bytes.ts` pattern) → `too_large`.

### Extraction

- `unpdf` `extractText` on the bytes, run in a **Worker** with a **20 s** wall-clock budget
  (terminate on overrun → `extract_failed`), at most **500 pages** read (`pages` reports the
  document's count; `truncated` true when more existed).
- Text per page joined with a blank line; whitespace normalised; stops once it has more than the
  clip body cap needs (`bodyCapForItemType` × 2 characters), so a huge document is not fully
  decoded for text the store would cut anyway.
- Empty text after extraction → `no_text` (a scanned PDF).
- Title: the PDF's `Info.Title` when non-empty and not a file name; else the request's `title`;
  else the URL's last path segment.

### Storage

`ingestClip` with `mode: "article"`, `url` = the requested URL (and `canonicalUrl` the same), the
extracted body, tags, `capturedAt`. Identity is the URL, so re-clipping updates the item, and a
page clip of the same URL is the same item. Metadata gains `format: "pdf"` and `pages`; no new
`source` field (I32 is untouched).

### Replies

| Case | Status | Body |
|---|---|---|
| stored | 200 | `{ id, status: "created" \| "updated", pages, truncated }` |
| bad body | 400 | `{ error: "invalid_body", field }` |
| scheme / host refused | 403 | `{ error: "host_not_allowed", host }` |
| fetch failed (DNS, TLS, timeout, non-200) | 502 | `{ error: "fetch_failed", status? }` |
| not a PDF | 422 | `{ error: "not_pdf" }` |
| over 25 MiB | 413 | `{ error: "too_large" }` |
| no text layer | 422 | `{ error: "no_text" }` |
| extraction failed / timed out | 422 | `{ error: "extract_failed" }` |
| ledger append failed | 500 | `{ error: "internal_error" }` |

Auth and scope errors are the shared ones (401; 403 with the scope gap naming `pdf`). The route's
**presence is the capability signal** for the client — a plain 404 means an older gateway; no
version floor.

### The host list

Stored in the gateway's config table under `clips.pdfHosts` (lower-cased exact hosts, ≤ 100).
CLI: `nimbus clip pdf-hosts list`, `add <host>`, `remove <host>`; `add` rejects a URL, a wildcard,
a port, or an IP literal outside private space only with an explanation. Changes are audited like
other clip settings.

## Security notes (for SECURITY-INVARIANTS)

A new invariant row **I-next — clip PDF fetch**: owner-initiated, token- and scope-gated,
ledgered before dispatch, https-or-allow-listed, every hop re-checked, 25 MiB / 60 s / 20 s / 500
pages bounded, no credentials sent, PDF-only response. Stated bound: the DNS-rebinding gap of
`safeFetch` (no IP pinning) applies; a rebinding host could aim one request at a private address
between check and connect. Mitigation in practice: the request is a bodiless GET with no
credentials, its response is only stored in the owner's own index, and it is never returned to the
caller beyond `{id, pages}`.

## Testing

Unit: URL/host gating (https, http only on list, userinfo, private resolution refused, list
permits, redirect re-gate, 6th hop); ledger row before dispatch and fail-closed; content-type and
magic sniff; byte cap by header and mid-stream; timeout; extraction (text PDF fixture, scanned
fixture → `no_text`, page cap, Worker budget overrun); title choice; ingest identity matches an
article clip of the same URL; every reply row above. Route: scope `pdf` required and not legacy;
rate bucket; I13 count 15. CLI: `pdf-hosts` add/remove/list and rejections.

## Docs

SECURITY-INVARIANTS (new row; I13 list; I29 `clip_fetch` class; I30's stale "five-name" count),
`architecture.md` (route table), `cli-reference.md` (`pdf-hosts`, the `pdf` scope),
`roadmap.md` (Phase 8 Wave 7 browser-extension row), CHANGELOG, `license-policy` note if it lists
notable deps.
