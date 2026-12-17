# Clip a PDF by URL — gateway design

**Date:** 2026-12-14 (revised after review the same day) · **Status:** draft for owner approval ·
**Client:** nimbus-web-clipper (Nimbus Companion). The browser side has its own spec.

## Intent

The browser extension clips a web page by reading the page's DOM. It cannot read a PDF. Chrome
shows PDFs in its own internal viewer and Firefox in a privileged pdf.js page, and neither lets an
extension inject a script. The only way to get the text is to download the file again. The
extension is **loopback-only** by design and talks to nothing but this gateway.

So the gateway downloads it. The extension sends the URL of the PDF the user has open. The gateway
fetches it with its own address checks, extracts the text in a short-lived child process, and
stores it as a clip: the same item a page clip of that URL would be. Every download is an egress
the owner can see in the ledger.

## Approaches

| Approach | Verdict |
|---|---|
| **The gateway downloads the PDF** (this spec) | Chosen. The extension stays loopback-only. Download, address checks, ledger and extraction sit in one place the owner controls. |
| The extension downloads the PDF and posts the bytes | Rejected. The extension would need a network destination other than `127.0.0.1`. Its broad `optional_host_permissions` are page access only, and its architecture says they never change where it sends anything. This route would break that rule, and the store listing's permission justifications with it. It would also send the user's cookies, which turns a clip into a credentialed request. |
| The extension reads the bytes from the open viewer | Not possible. Neither browser lets an extension script run in its PDF viewer. |

What gateway fetch costs: login-protected PDFs do not work, because the gateway has no browser
cookies. The owner accepted that. Such a URL fails clearly and the client falls back to a bookmark.

## Goals

- `POST /v1/clips/pdf` `{ url, capturedAt, tags?, title? }` stores the PDF's text as a
  `nimbus:web_clip`. Identity follows the same rule as an `article` clip of that URL. The reply is
  shaped like `POST /v1/clips` and adds `pages` and `truncated`.
- Public `https` PDFs work without setup.
- Private-network and intranet hosts work only after the owner lists them under
  `[clips] pdf_hosts` in `nimbus.toml`.
- Every request is ledgered before it is sent (I29, fail-closed), one row per redirect hop, under
  the caller's verified token label.
- Each failure returns its own stable error code that the client can explain: a scanned PDF, a
  login page instead of a PDF, a file that is too large, a host that is not allowed, a busy
  extractor.

## Non-goals

- **Login-protected PDFs.** A sign-in page served as HTML fails as `not_pdf`; a 401 or 403 from
  the server fails as `auth_required`, so the client can say the PDF needs a sign-in.
- OCR of scanned PDFs. The answer is `no_text`.
- Fetching any other content type. This route accepts a PDF response and nothing else.
- Images, figures or layout. The body is plain text, as for every clip.
- A CLI or IPC command that edits the host list. In v1 the owner edits `nimbus.toml` (see
  [The host list](#the-host-list)).

## Anti-goals

- Any caller reaching loopback, link-local, cloud metadata or other non-public space without the
  owner having listed that host. Loopback is never reachable, listed or not.
- A redirect from a public URL into a listed private host.
- A malicious PDF hanging, crashing or exhausting the gateway process (decompression bombs, huge
  page counts, pathological fonts).
- An egress the ledger does not show, or one attributed to a label the caller supplied.

## Constraints and existing parts

- **I13.** A new HTTP write route goes through `WRITE_ROUTE_ALLOWLIST` with bearer auth. The list
  in `ipc/http-write-routes/allowlist.ts` grows from 14 to 15. The I13 test, `audit:status-drift`,
  `docs/architecture.md`'s route table and SECURITY-INVARIANTS change with it (the
  `/nimbus-http-write-surface` playbook).
- **I29.** One row is appended before each outbound request, and a failed append aborts the
  request. `appendEgressEntry` is confined to `egress/*` (D22). The route gets an appender from a
  new `egress/clip-fetch-egress.ts`.
- **Precedents.** For address checks and ledgering a refused request: **I39**'s broker
  (`toolgen/toolgen-broker.ts`, `toolgen/toolgen-address-guard.ts`). It allows `https:` only,
  checks every resolved address, and appends a `blocked` row for a refusal, DNS failure included.
  For a bounded streaming download with a wall-clock abort: `multimodal/cloud-bytes.ts`, an I29
  `sync`-class appender inside I37's media pass. For a one-shot sandboxed child with a timeout and
  an output cap: `connectors/lazy-mesh/iac-cost-runner.ts` and `trivy-runner.ts`. For a zero-reach
  child of the gateway's own binary: the `__nimbus-eval` role (`extensions/eval/eval-spawn-spec.ts`).
- **`util/safe-fetch.ts` is not reused for the download.** `safeFetchFollowing` cannot do what this
  route needs:
  - `assertSafeUrl` accepts `http:` on every hop, so an `https` URL can redirect down to `http`.
  - `safeFetch` throws on any private address, so a listed host can never pass through it.
  - There is no hook for a host list, no userinfo check, no port rule and no proxy check.
  - It does not cancel 3xx bodies.

  The route gets its own redirect loop. It does reuse the address classifier, which this work
  hardens (see [Address classification](#address-classification)).
- **DNS rebinding** (no IP pinning) is a known bound of `safeFetch`, and this route keeps it. It is
  smaller here because an unlisted host is reached on port 443 only.
- **Clip storage:** `clips/clip-ingest.ts`. I32 requires that a second production caller of
  `ingestClip` go through `validateClipInput`. The body cap is `bodyCapForItemType`
  (`BODY_MAX_PROSE`, 16,384 characters, for `nimbus:web_clip`).
- **Dependency:** `unpdf` (MIT), a wrapper over Mozilla's pdf.js (Apache-2.0) that runs without a
  canvas. It is added **in this PR**, an owner-approved exception to the bulk-update rule, called
  out at the top of the PR description. Licences are checked against
  [`docs/license-policy.md`](../../license-policy.md). `bun run audit:js-licenses` must pass on
  `unpdf` and all of its transitive dependencies on Linux CI.

## Design

### The route — `POST /v1/clips/pdf`

- **Scope `pdf`:** new, and not in `LEGACY_SCOPES`. The owner grants it with
  `nimbus clip scopes <label> --set …,pdf`. It is a separate scope because this is the only clip
  route that makes the gateway reach out to the internet. `API_SCOPES` grows from 9 to 10.
- **Request body:** at most 8 KiB.
  - `url`: a string of at most 2,048 characters.
  - `capturedAt`: an integer, epoch ms.
  - `tags`: optional, as on `/v1/clips`.
  - `title`: optional, at most 300 characters. This is the tab title, used when the PDF has none.

  A validation failure returns `400 { error: "invalid_request", field }`, the same shape as
  `POST /v1/clips`. That keeps it distinct from `parseBody`'s `invalid_body`, which means the
  stream could not be read.
- **Rate limits, two layers:**
  - **Before auth** there is a body bucket like every labelled-token route: `checkAuth` returns
    the constant fingerprint `"pdf"` and the limit is `MAX_REQUESTS_PER_WINDOW_DEFAULT` (60/min).
    It bounds the work done before the token is checked, which is 8 KiB × 60/min. As on every
    labelled-token route, this bucket is shared, so unauthenticated local callers can drain it.
  - **After auth** the download limit is **6/min per verified token**. It is checked inside the
    route with the same `HttpWriteRateLimiter`, keyed `pdf-dl:<token fingerprint>`, and runs
    before any address check or ledger row. A request over the limit gets `429 rate_limited`.
    This bounds download volume at 6 × 10 MiB = 60 MiB/min per token.
- **Concurrency:** one PDF clip at a time across the gateway. The slot is taken before the
  download and held through extraction, and it is released on every exit, failures included. A
  request that arrives while the slot is held gets `429 { error: "busy" }` with `Retry-After: 5`
  before anything is downloaded. The route checks the slot before the per-token download limit,
  so a `busy` refusal spends none of the token's 6 downloads.

### The download

There is one dedicated loop, `clips/pdf/pdf-fetch.ts`, with at most **5 redirects** (6 requests)
and a **60 s** wall clock that covers every hop and the body.

**Before the first hop:** if any of `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` or their lower-case
forms is set and non-empty in the gateway's environment, the route refuses with
`503 { error: "proxy_configured" }`. The reason: Bun's `fetch` sends requests through
`HTTP_PROXY`/`HTTPS_PROXY` (bun-types 1.4.1, `docs/guides/http/proxy.mdx`; the gateway's own
`test/e2e/gateway-bind-first.e2e.test.ts` relies on it). With a proxy in the path, the proxy
resolves the name and the gateway's address check proves nothing. Bun's per-request `proxy` option
can set a proxy but has no documented way to turn one off, and `NO_PROXY` matching is not
documented in those types. Refusing is the only behaviour this design can show to be correct.

**Every hop, in order:**

1. **Parse.** Use `new URL()`. Refuse userinfo (`username` or `password`). Refuse a hostname that
   ends in `.` as `host_not_allowed`. (Only the host list's entries have a trailing dot stripped,
   at load time; a request hop's hostname is never rewritten.)
2. **Classify the host.** The host is *listed* if `[clips] pdf_hosts` has an entry for this host
   and port (see [The host list](#the-host-list)). **A hop may be listed only if the original URL
   was listed.** If the request started at an unlisted host, every hop must reach public addresses,
   so a public page cannot redirect into the owner's intranet.
3. **Scheme.** `https:` is always allowed. `http:` is allowed only for a listed host.
4. **Port.** For an unlisted host, only the scheme's default port is allowed (443 for https). For
   a listed host, an entry without a port allows the default port, and an entry with a port allows
   only that port.
5. **Resolve and check addresses.** If the host is an IP literal, classify the literal. Otherwise
   resolve all addresses with `lookup(host, { all: true })` and classify each one.
   - An unlisted host passes only if **every** address is `public`.
   - A listed host passes if no address is `local` (loopback, unspecified, link-local, multicast,
     zone-scoped). Private ranges are allowed for a listed host.
6. **Ledger.** Append one `clip_fetch` row (see [Ledger](#ledger)). Its status is `authorized` if
   checks 1–5 passed, or `blocked` if any of them refused after the URL parsed (DNS failure
   included, as I39 does). An append failure aborts with `500 internal_error` and nothing is sent.
   A `blocked` hop ends the request with the matching error.
7. **Request.** Send a `GET` with `redirect: "manual"`, no cookies, no `Authorization`, and these
   headers: `Accept: application/pdf`, `Accept-Encoding: identity`,
   `User-Agent: Nimbus/<version> (clip-pdf)`. Every hop gets these headers and nothing else.
8. **On a 3xx with `Location`:** cancel the response body (`res.body?.cancel()`), resolve
   `Location` against the current URL, and loop. A 6th redirect fails as `fetch_failed`.
9. **On anything but 200:** cancel the body. A 401 or 403 on the response that ends the chain
   fails as `auth_required`; every other status fails as `fetch_failed`. **No upstream status or
   detail is returned in any body.** For a listed host a status would be an oracle into the
   owner's network. `auth_required` is the one deliberate exception to that, and it reveals only
   "this server wants a sign-in" (see [Owner decisions](#owner-decisions-2026-12-14)).
10. **On 200: content-type gate.** Parse the media type: the part before `;`, trimmed and
    lower-cased. The following fail as `not_pdf` **before the body is read**: `text/*`, `image/*`,
    `audio/*`, `video/*`, `font/*`, `multipart/*`, `application/json`, `application/xml`,
    `application/javascript`, `application/xhtml+xml`, and any `+json` or `+xml` suffix. Anything
    else, including `application/pdf; charset=binary`, `application/octet-stream` or a missing
    header, goes on to the magic check.
11. **Size cap: 10 MiB.** Refuse early when `Content-Length` is over the cap, and abort the stream
    once the bytes read pass it (the `cloud-bytes.ts` pattern). Either way the error is
    `413 too_large`. The count is of bytes the body stream yields, so a server that compresses
    despite `identity` is still bounded after decoding.
12. **Magic.** The body must begin with `%PDF-`, or the request fails as `not_pdf`. This check
    runs whatever the content type said. A `text/html` page that begins with `%PDF-` has already
    failed at step 10. Stated bound: the rare file with bytes before its header fails as `not_pdf`.

### Address classification

**One shared classifier.** The parsing in `toolgen/toolgen-address-guard.ts` (strict dotted IPv4;
IPv6 parsed to 8 hextets, covering compressed, full and dotted-tail forms) moves to a new
`util/ip-address.ts`. It exposes `classifyAddress(addr): "public" | "private" | "local"`.

`util/safe-fetch.ts`'s `isPrivateAddress` becomes `classifyAddress(addr) !== "public"`.
`toolgen-address-guard.ts` keeps its own narrower `isForbiddenAddress` policy but uses the shared
parser.

| Class | IPv4 | IPv6 |
|---|---|---|
| `local` | `0/8`, `127/8`, `169.254/16`, `224/4` (multicast) | `::`, `::1`, `fe80::/10`, `ff00::/8`, **any address with a `%zone`** |
| `private` | `10/8`, `100.64/10` (CGNAT, kept), `172.16/12`, `192.0.0/24`, `192.0.2/24`, `192.168/16`, `198.18/15`, `198.51.100/24`, `203.0.113/24`, `240/4` (includes `255.255.255.255`) | `fc00::/7`, `fec0::/10`, `64:ff9b:1::/48` (RFC 8215 local-use NAT64), `100::/64`, `2001:db8::/32`, `2001::/32` (Teredo) |
| *embedded IPv4, judged by the IPv4 it carries* | — | `::ffff:0:0/96` (mapped), `::/96` (compatible, e.g. `::7f00:1`), `64:ff9b::/96` (NAT64), `2002::/16` (6to4, bits 16–47) |
| `public` | everything else | everything else |

An unparseable string classifies as `local`, which fails closed. Today `isPrivateAddress` returns
`false` for one. That makes it a behaviour change, but no caller hands it a non-address.

**Gaps this closes in `isPrivateAddress`,** each checked against the code on Bun 1.4.5:

- `::7f00:1`, `::127.0.0.1`, `0:0:0:0:0:0:0:1` and `0:0:0:0:0:ffff:7f00:1` all return `false`.
  The current code matches IPv6 only by string prefix.
- `::1%lo` and `2001:db8::1%eth0` return `false`. `fe80::1%eth0` already returns `true`, because
  Bun's `isIP` accepts a zone and returns 6, and the `fe8` prefix matches.
- `64:ff9b:1::/48`, `2002::/16`, `ff00::/8`, `224/4`, `240/4`, `198.18/15` and `192.0.0/24` are
  all treated as public today.

**Who else calls `isPrivateAddress`:**

- `ipc/share-rpc.ts` and `share/verify-share.ts`, through `safeFetch`: the share sink and share
  verification.
- `multimodal/build-media-pass-deps.ts`, through `safeFetchFollowing`: cloud media byte URLs.

None of them has a legitimate destination in the newly refused ranges. The change is a hardening
for all three, and the PR lists it under its own CHANGELOG line. `toolgen`'s policy is not widened.

### Ledger

There is a new egress class, **`clip_fetch`**, at `per-call` granularity. Each class added so far
has recorded why it did not reuse an existing one (`egress-source-type.ts`'s header), and this one
must too:

- `sync` means a connector sync run.
- `task` implies the executor gated the call.
- `session` must keep claiming `none`.
- The candidate closest in meaning is the `/v1/items/fetch` targeted fetch. It is ledgered as
  `sync` because it reaches configured connector hosts only. This route reaches an arbitrary
  public host chosen by the caller, so it needs its own class.

**The row:** one per hop, appended before that hop's request (step 6 above). It is append-only,
with no outcome update afterwards and no `outcome` marker.

| Field | Value |
|---|---|
| `source_type` | `clip_fetch` |
| `source_id` | the **verified** token label (never a value from the request body) |
| `destination` | the hop's host, plus `:port` when the port is not the default |
| `method` | `clip.pdf.fetch` |
| `payload_summary` | `hop <n>` plus `listed` / `public` (never the path or query, which may carry tokens) |
| `hitl_status` | `not_required` (the owner's consent is the `pdf` scope grant) |
| `result_status` | `authorized` or `blocked` |

**Files a new class touches.** The precedent is `iac_cost` in #2280.

- `egress/egress-source-type.ts`: add the member and its rationale paragraph. It is not a marker.
- `egress/egress-coverage.ts`:
  - Insert `clip_fetch` into `COVERAGE_CLASSES` in **sorted order, between `chatops` and
    `http`**. The order is part of the boot marker's wire format.
  - Add it to `THIS_BINARY_COVERAGE` (`per-call`) and `ALL_NONE_COVERAGE`.
  - Fix the header prose that counts the non-`none` classes.
- `egress/clip-fetch-egress.ts` (new): `recordClipFetchEgress`, the class's only appender.
- Tests to update: `egress/egress-coverage.test.ts`, `egress/egress-source-type.test.ts`,
  `egress/egress-boot-marker.test.ts`, `security-invariants/i29-egress-ledger.test.ts`, and
  `egress/clip-fetch-egress.test.ts` (new).
- `packages/cli/src/commands/prove.ts`: add a `COVERAGE_CLASS_LABELS` entry ("PDF downloads for
  web clips"). `prove-format.test.ts`'s label scan covers it.
- **D22 (clip-fetch):** a new rule file in `scripts/structure-audit/invariants/`, with its test,
  modelled on the `iac-cost-egress` rule there. It confines `recordClipFetchEgress` to its
  definition and `clips/pdf/pdf-fetch.ts`. It is registered in `check-nimbus-invariants.ts`, a
  `report-*.ts`, and `rule-anchors.ts`.
- SECURITY-INVARIANTS I29: add the class paragraph, add the appender to the list, and change
  "TEN classes" to eleven.

**Upgrade window.** `parseCoverage` requires every member of `COVERAGE_CLASSES` to appear in a
marker. A boot marker written by a binary from before `clip_fetch` cannot be parsed, so it folds
to `ALL_NONE_COVERAGE`. As a result, a `nimbus prove` window that spans the upgrade reads
**`indeterminate`**. That is fail-safe and expected. The CHANGELOG states it as #2280 did.

### Extraction — a short-lived child process

**Decision: a child process, not a Worker.** The evidence:

- **A Worker shares the gateway's heap.** A decompression bomb that allocates gigabytes takes the
  gateway down before any timer fires. Bun gives no way to cap a Worker's memory: in bun-types
  1.4.1, `resourceLimits` is commented out of `WorkerOptions`, and `smol` only picks the smaller
  heap configuration.
- **The gateway already spawns itself in roles.** `index.ts` dispatches on `ROLE_SENTINELS`, and
  `__nimbus-eval` already runs a zero-network, zero-credential child under the sandbox. One-shot
  children with a timeout and an output cap are an established shape (`iac-cost-runner.ts`,
  `trivy-runner.ts`).
- **No memory-limit mechanism exists in the gateway.** A search for rlimit, `resourceLimits`, job
  objects and `MemoryMax` finds none. The child is still the isolation that matters: if it runs out
  of memory, it dies, and the gateway survives.

**The role.** `ROLE_SENTINELS` gains `pdf: "__nimbus-pdf-extract"`. `index.ts` reaches it through a
dynamic import (`entry-graph.test.ts`), so the role never evaluates the gateway module graph.
`unpdf` is imported only by `clips/pdf/pdf-extract-role.ts`.

**The spawn** (`clips/pdf/pdf-extract-runner.ts`) follows `iac-cost-runner.ts`:

- **Sandbox:** spawned through the `SandboxRunner` under policy `clip-pdf.<runId>`. That policy has
  `network: []` and `write: []`, and can read only the runtime's own paths (as eval). It sets
  `releaseGrantsOnExit`, and its `cwd` is an empty per-run directory under the sandbox root,
  removed on every path.
- **Environment:** `extensionProcessEnv({})`, which carries baseline keys and no credential (I1).
- **Unconfinable:** if `canConfine(policy)` returns a reason, the route refuses with
  `503 { error: "extract_unavailable" }` and logs the reason. The check runs before the download as
  well as at the spawn, so a request that cannot be extracted makes no request and appends no row.
  This matches the Trivy, Infracost and eval runners, which also refuse rather than run unconfined.
- **Compiled binary only:** a gateway running from a dev tree also answers
  `503 { error: "extract_unavailable" }`, on every platform. There the role would be
  `bun <repo>/packages/gateway/src/index.ts __nimbus-pdf-extract`, and the confined child cannot
  load the gateway source or `unpdf` from `node_modules`: the policy grants only the runtime's read
  paths, and on Windows a file entry point under the AppContainer fails outright
  (`exec/exec-runtimes.ts`). The extension role's dev-tree workaround, an inline `bun -e`, works
  only because its code sits in a granted stage; no inline form can carry `unpdf`, and granting the
  source tree would widen the sandbox. Tests use a fake `SandboxRunner`; the real path is proven
  against a compiled binary.
- **Input:** the PDF bytes are written to the child's stdin and then stdin is closed. The gateway
  drops its reference once the write completes. There is no `ArrayBuffer` transfer because there
  is no Worker.
- **Output:** one JSON object on stdout, capped at 512 KiB. Going over the cap means `SIGKILL` and
  `extract_failed`. stderr is drained and never read.
- **Wall clock: 20 s.** Overrunning it sends `SIGTERM`, then `SIGKILL` after 3 s, and the result
  is `extract_failed`.
- **Memory:** on Linux the role raises its own `/proc/self/oom_score_adj` to 1000 at start, on a
  best-effort basis (a failure is ignored), so the kernel's OOM killer picks it before the gateway.
- **Gateway shutdown:** `killAll` kills a live child.
- **The output is untrusted.** A hostile PDF may have taken over the child, so the parent checks
  the result with a type guard. It accepts `pages` only as a non-negative integer, cuts `text` to
  the character budget, cuts `title` to 300 characters, strips control characters, and turns any
  other shape into `extract_failed`.

**Inside the child:**

- Open the bytes with `getDocumentProxy(bytes, { useWasm: false, useSystemFonts: false,
  disableFontFace: true })`. (An earlier draft named `isEvalSupported`; the pdf.js bundled in unpdf 3.1 has
  no such option and contains no `eval` or `new Function`, so there is nothing to switch off. `useWasm: false`
  is set too, so no WebAssembly decoder is loaded.) No `cMapUrl` or `standardFontDataUrl` is set, so nothing is fetched,
  and the sandbox has no network anyway.
- An encrypted or corrupt document fails as `extract_failed`.
- Loop over pages `1..min(numPages, 500)`. For each page, call `getTextContent()`, join its items,
  and call `page.cleanup()`. **Stop once the text gathered exceeds the character budget**, which is
  `bodyCapForItemType` × 2 (32,768). Then call `pdf.destroy()`.
- Do not use `unpdf`'s `extractText`: it decodes every page before it returns.
- Pages are joined with a blank line and whitespace is normalised.
- The reply is `{ text, numPages, pagesRead, stoppedEarly, infoTitle? }`.

**After the child:**

- Empty text means `no_text` (a scanned PDF).
- **Title:** the PDF's `Info.Title` if it is non-empty and not a file name (a title that contains
  `/` or `\`, or ends in `.pdf`, `.doc`, `.docx`, `.odt`, `.rtf`, `.txt`, `.ppt`, `.pptx`, `.xls`,
  `.xlsx`, `.tex`, `.ps` or `.indd`, case-insensitive). Otherwise the request's
  `title`. Otherwise the URL's last path segment, percent-decoded and cut to 300 characters.

### Storage

The PDF route builds a plain clip payload: `mode: "article"`, `url` (the requested URL, not the
last hop), the extracted `body`, `title`, `tags` and `capturedAt`. The payload goes through
**`validateClipInput`**, as I32 requires of a second caller.

The gateway's own PDF facts go to `ingestClip` as a **separate internal argument**, never inside
the validated payload: `ingestClip(db, validated, scheduleEmbedding, { pdf: { pages, truncated } })`.

- **Metadata** gains `format: "pdf"` and `pages`. There is no new `source` field, so I32's
  five-field whitelist is untouched.
- **Truncation:** `truncated` is true when any of these is true:
  - the 500-page cap stopped the loop;
  - the character budget stopped it early;
  - the body is over the clip body cap.

  `ingestClip` passes `bodyTruncated: true` to `upsertIndexedItem` in the first two cases. The
  third it already detects by length. The response's `truncated` is that same value.
- **Word counts:** after an early stop, `sourceWordCount` is the word count of the extracted
  prefix, not of the whole PDF. This is stated, not hidden.
- **Identity** is `canonicalizeUrl(url)`, the same as an `article` clip. A re-clip updates the item,
  and a page clip of the same URL is the same item. Metadata is replaced wholesale on upsert, so a
  later page clip of that URL drops `format` and `pages`, the same last-write-wins rule `tags` and
  `source` follow.

### Replies

| Case | Status | Body |
|---|---|---|
| stored | 200 | `{ id, status: "created" \| "updated", pages, truncated }`; `pages` is the PDF's page count (`numPages`), not the pages read |
| bad request body | 400 | `{ error: "invalid_request", field }` |
| unreadable body stream | 400 | `{ error: "invalid_body" }` (shared `parseBody`) |
| scheme, userinfo, port, list or address refused on the requested URL's own host | 403 | `{ error: "host_not_allowed", host }` (the caller already knows this host) |
| the same refusal on a redirect hop | 403 | `{ error: "host_not_allowed" }`, with no `host`: a redirect target is upstream detail (the `blocked` ledger row still records the hop's destination) |
| the server answered 401 or 403 | 502 | `{ error: "auth_required" }`, with no upstream status |
| DNS failure, TLS failure, timeout, any other non-200, more than 5 redirects | 502 | `{ error: "fetch_failed" }`, with no upstream status |
| not a PDF (content type or magic) | 422 | `{ error: "not_pdf" }` |
| over 10 MiB | 413 | `{ error: "too_large" }` |
| no text layer | 422 | `{ error: "no_text" }` |
| encrypted, corrupt, timed out, child output over cap or malformed | 422 | `{ error: "extract_failed" }` |
| download limit (6/min per token) | 429 | `{ error: "rate_limited" }` |
| extractor busy | 429 | `{ error: "busy" }`, `Retry-After: 5`; checked before the download limit, so it spends none of it |
| proxy environment set | 503 | `{ error: "proxy_configured" }` |
| sandbox cannot confine the extractor | 503 | `{ error: "extract_unavailable" }` |
| ledger append failed | 500 | `{ error: "internal_error" }` |

Auth and scope errors are the shared ones: 401, and 403 with the scope gap naming `pdf`.

**Why `auth_required` is 502 and not 401 or 403.** The gateway's own 401 and 403 already mean
"your token is bad" and "your token lacks a scope". The client must never mistake a PDF host's
sign-in wall for its own pairing failing. Every failure of the upstream server is a 502 on this
route (`fetch_failed` too), and the `error` code is what tells them apart.

**Capability notes for the client:**

- The route's **presence is the capability signal**: a plain 404 means an older gateway. There is
  no version floor.
- Branch on `error`, never on the status alone: 502 carries both `auth_required` and
  `fetch_failed`, 422 carries `not_pdf`, `no_text` and `extract_failed`, 429 carries
  `rate_limited` and `busy`, and 503 carries `proxy_configured` and `extract_unavailable`.
- `auth_required` and `not_pdf` are the two answers a login-protected PDF produces. The client
  explains `auth_required` as "this PDF needs a sign-in", explains `not_pdf` as "the server sent a
  page, not a PDF (often a sign-in page)", and offers a bookmark for both.

### The host list

Owner-edited in `nimbus.toml`, read through the layered config (packs, base file, active profile).
There is no database table, no migration, no CLI and no IPC mutator.

```toml
[clips]
pdf_hosts = ["docs.intranet.example", "wiki.corp.example:8443", "10.20.0.5", "[fd00::12]"]
```

- **Reader:** a new `config/clips-toml.ts`, in the `config/iac-toml.ts` pattern, registered in
  `config/config-explain.ts`. It is read on each request through `layeredConfigText`, whose
  snapshot re-reads the files, so an edit takes effect on the next request without a restart.
- **List limit:** at most 64 entries, the shared bound in `config/strict-string-list.ts`. A list
  over the bound, or one that does not parse as a list of quoted strings, is ignored whole (the
  section falls back to no listed hosts and says so through `nimbus config explain`). `pdf_hosts = []`
  is an empty list, not an error.
- **Normalisation of each entry, at load time:**
  - Parse with `new URL("https://" + entry)`. That applies punycode to IDN names, lower-cases the
    host, and turns decimal, octal, hex and short IPv4 forms into dotted form (checked:
    `2130706433`, `0177.0.0.1`, `0x7f000001` and `127.1` all become `127.0.0.1`).
  - Strip one trailing dot from the host.
  - Unwrap IPv6 brackets for classification with `unbracketHost`.
  - Keep an explicit port as written. The port is read from the entry's own text, not from
    `URL.port`, which drops a default port: `host:443` lists port 443 only, never port 80.
- **Rejection of an entry:** the entry is dropped and the rest are kept. An entry is rejected if it
  has any of these:
  - a path, query or fragment;
  - userinfo;
  - a wildcard (`*`);
  - an empty host or a port that does not parse;
  - an IPv4 literal not written in dotted-decimal form (it parses, but the owner wrote something
    other than what will be matched);
  - an IP literal whose class is `public` (a hard reject: a public host needs no listing, and
    listing one would allow plain `http` to it);
  - an IP literal whose class is `local` (loopback is the gateway's own API).
- **Reporting rejects:** each rejected entry is logged at warn with the entry and the reason, once
  per config snapshot version. All of them are also joined into one message through
  `sectionFallbackSink(configDir, "clips")`, since the sink keeps one message per section, so
  `nimbus config explain` shows them.
- **Matching:** a request hop is listed when its normalised host equals an entry's host, and either
  the entry has no port and the hop uses the scheme's default port, or the entry's port equals the
  hop's port. Matching is exact: no suffixes and no wildcards.
- **A listed name that resolves to a `local` address** is still refused at step 5.

A CLI (`nimbus clip pdf-hosts …`) is deferred. If one lands, it needs:

- the I63 owner-write gate, which `tryDispatchClipRpc` does not have today;
- a LAN refusal (I5), Tauri allowlist absence (I7) and a demo refusal (I41);
- an audit row, which `clip.*` RPCs do not write today;
- `toml-section-writer.ts`, which respects D35 and profiles.

## Owner decisions (2026-12-14)

1. **Proxy environment:** refuse with `503 proxy_configured`. A gateway behind a proxy cannot clip
   PDFs.
2. **No sandbox for the extractor:** refuse with `503 extract_unavailable`. There is no unconfined
   fallback.
3. **Login-protected PDFs:** a 401 or 403 from the server answers `502 auth_required`, distinct
   from `fetch_failed`. No upstream status appears in any body.

Confirmed with them, as the controller's calls:

- The `local` address class (loopback, unspecified, link-local, multicast, zone-scoped) is refused
  even for a listed host, and a `local` IP literal is rejected from the list.
- A refused hop appends a `blocked` ledger row, following I39.
- The new error codes are `busy`, `proxy_configured`, `extract_unavailable` and `auth_required`.
- The new invariant is I65.
- The shared `isPrivateAddress` hardening ships in this PR and gets its own CHANGELOG line,
  because it also changes the share sink, share verification and cloud media downloads.

## Security notes (for SECURITY-INVARIANTS)

**New invariant I65 — clip PDF fetch** (`clips/pdf/pdf-fetch.ts`). A web-clip PDF download:

- is made only on a verified token holding the `pdf` scope;
- ledgers one `clip_fetch` row per hop before that hop, and aborts if the append fails;
- reaches non-public addresses only for an owner-listed host, and only when the original URL was
  listed;
- refuses a host that resolves to a `local` address (checked at lookup; DNS rebinding between
  the check and the fetch is a stated bound);
- sends no credentials and uses no proxy;
- accepts only a 200 `%PDF-` body of at most 10 MiB, within 60 s.

Extraction runs only in the sandboxed `__nimbus-pdf-extract` child, with 20 s, 512 KiB of output,
500 pages and one job at a time. The triple rule applies: the wiring, this row, and
`security-invariants/i65-clip-pdf-fetch.test.ts` land in the same commit. The CLAUDE.md and
GEMINI.md tables and their "I1–I64" ceilings move to I65.

**Stated bounds:**

- **DNS rebinding.** As in `safeFetch`, the address is checked at `lookup` and `fetch` resolves
  again. A rebinding host could aim one request at a different address between the two. For an
  unlisted host that request is a bodiless `GET` on port 443, with no credentials. Its response
  must be a `%PDF-` file of at most 10 MiB, it is stored only in the owner's own index, and the
  caller gets back only `{ id, status, pages, truncated }`.
- **Memory.** The extraction child has no hard memory cap, because the gateway has no mechanism
  for one on any platform. A decompression bomb can grow the child until the OS refuses an
  allocation or the OOM killer acts. The gateway process is not the one growing, on Linux the
  child's raised `oom_score_adj` makes it the preferred victim, and the 20 s clock bounds the
  duration. A machine-wide memory spike of up to 20 s is possible.
- **Proxies.** A gateway started with proxy environment variables cannot clip PDFs.
- **A file with bytes before `%PDF-`** fails as `not_pdf`.

Other invariants to update:

- **I13:** the route list, 14 → 15.
- **I29:** the `clip_fetch` class (see [Ledger](#ledger)).
- **I30:** its statement still says "the five-name `ApiScope` vocabulary". Replace the count with a
  reference to `API_SCOPES` (10 names with `pdf`).
- **I32:** name the second caller and say that it goes through `validateClipInput`.

## Testing

**Address classification** (`util/ip-address.test.ts`, and `safe-fetch.test.ts` for its callers):

- Every row of the classification table, including:
  - `::7f00:1`, `::127.0.0.1`, `0:0:0:0:0:0:0:1` and `0:0:0:0:0:ffff:7f00:1`;
  - mapped addresses in dotted and hex form;
  - `64:ff9b::7f00:1`, `64:ff9b:1::1` and `2002:7f00:1::`;
  - `fe80::1%eth0`, `::1%lo` and `2001:db8::1%eth0`;
  - `100.64.0.1`, `224.0.0.1`, `240.0.0.1`, `198.18.0.1` and `192.0.0.1`.
- An unparseable string classifies as `local`.
- `toolgen`'s `isForbiddenAddress` results are unchanged.

**The redirect loop** (`clips/pdf/pdf-fetch.test.ts`, with injected `lookup` and `fetch`):

- Scheme, userinfo and port:
  - `http` is refused unlisted and allowed listed;
  - userinfo is refused in the URL and in a redirect `Location`;
  - a non-443 port is refused unlisted;
  - a listed `host:port` allows that port only, and a listed bare host allows the default port only.
- Redirects:
  - an `https` → `http` downgrade is refused unlisted;
  - a public start → listed private host is refused, with a `blocked` row;
  - a refusal on a redirect hop answers `host_not_allowed` with no `host` field, and one on the
    requested URL's own host carries that host;
  - a listed start → listed host is allowed;
  - a name that resolves private is refused unlisted;
  - a listed name that resolves to loopback is refused;
  - the 6th redirect fails as `fetch_failed`;
  - 3xx bodies are cancelled.
- Proxy: with `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` set (each case), the route returns
  `proxy_configured` and makes no lookup and no request.
- Errors: a 401 and a 403 each return `auth_required`, including after a redirect, and a 500
  returns `fetch_failed`. None of the bodies has a status field.
- Timeout: the 60 s clock applies across hops.
- Content type and magic:
  - `application/pdf; charset=binary` is accepted;
  - `application/pdf` with an HTML body is `not_pdf`;
  - `text/html` whose body starts with `%PDF-` is `not_pdf`, refused before the body is read;
  - `application/octet-stream` and a missing content type go on to the magic check.
- Size: an over-cap `Content-Length` and an over-cap stream are each `too_large`.

**Ledger:**

- One row per hop, appended before that hop's `fetch`. A redirect target's host is ledgered.
- A `blocked` row for a refused hop, DNS failure included.
- An append failure means no request.
- `source_id` is the verified label even when the body carries a `label` field.
- `egress-coverage.test.ts`: sorted order, and `THIS_BINARY_COVERAGE` / `ALL_NONE_COVERAGE`.
- `prove.ts` labels.
- An old boot marker parses to `null`, so the upgrade window reads `indeterminate`.
- D22 (clip-fetch) catches an append from an unlisted file.

**Extraction** (`clips/pdf/pdf-extract-runner.test.ts`, `pdf-extract-role.test.ts`):

- a text PDF fixture is extracted;
- a scanned fixture gives `no_text`;
- an encrypted fixture and a corrupt fixture each give `extract_failed`;
- the page cap and the character-budget early stop each set `truncated`;
- a timeout runs `SIGTERM` then `SIGKILL`;
- stdout over 512 KiB and malformed or hostile child JSON each give `extract_failed`;
- `canConfine` refusal gives `extract_unavailable`;
- a second concurrent request gets `busy`;
- the child environment has no credential (`extensionProcessEnv({})`);
- `entry-graph.test.ts` covers the new role.

**Storage:**

- The payload passes through `validateClipInput`.
- `format` and `pages` arrive only through the internal argument.
- `bodyTruncated` is set on an early stop.
- A PDF clip and an `article` clip of the same URL have the same identity, including when they
  differ only by tracking parameters or a fragment.
- The URL-segment title is percent-decoded and cut to 300 characters.
- A PDF `Info.Title` that is a file name is ignored.

**Route:**

- The `pdf` scope is required and is not in `LEGACY_SCOPES`.
- `invalid_request` with `field`.
- The pre-auth bucket (60) and the post-auth per-token limit (6). One token's limit does not
  starve another's.
- The I13 count is 15, and the `http-route-auth` completeness test passes.

**Config** (`config/clips-toml.test.ts`):

- Accepted forms: IDN to punycode, trailing dot, brackets, `host:port`, private IPv4 and IPv6.
- Rejected forms, with their messages: paths, wildcards, userinfo, public and `local` IP literals,
  and `2130706433` / `0177.0.0.1` / `0x7f000001` / `127.1`.
- More than 64 entries.
- The `config explain` fallback.

**Invariant:** `security-invariants/i65-clip-pdf-fetch.test.ts`, covering wiring and behaviour.

## Touched beyond the gateway source

- `packages/cli/src/commands/clip.ts`: add `pdf` to `CLIP_USAGE`'s scope list, with a one-line
  description.
- `docs/SECURITY-INVARIANTS.md`: I65, I13, I29, I30 and I32 as above.
- `CLAUDE.md` and `GEMINI.md`: the I65 row and the I1–I65 ceiling.
- `docs/architecture.md`: the route table and the new egress class.
- `docs/cli-reference.md`: the `pdf` scope and `[clips] pdf_hosts`.
- `docs/roadmap.md`: the Phase 8 Wave 7 browser-extension row.
- `docs/CHANGELOG.md`: the route; the `isPrivateAddress` hardening as its own line; the `nimbus
  prove` upgrade window.
- `.claude/commands/nimbus-file-map.md`: `clips/pdf/`.
