# I65 — a web-clip PDF download is ledgered per hop, reaches non-public space only for an owner-listed start, and is extracted only in the sandboxed child

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:** `POST /v1/clips/pdf` makes the gateway download a PDF the caller names and store its text as a web clip. That download (`clips/pdf/pdf-fetch.ts`):

- is made only on a verified token holding the `pdf` scope (not in `LEGACY_SCOPES`; the owner grants it with `nimbus clip scopes <label> --set …,pdf`);
- ledgers one `clip_fetch` row per hop BEFORE that hop (`blocked` for a refused hop, `authorized` otherwise), and aborts with `internal_error` when the append fails: no row, no request;
- reaches non-public addresses only for a host the owner listed in `[clips] pdf_hosts`, and only when the ORIGINAL URL was listed — a public start that redirects to a listed private host is refused;
- refuses a hop whose host resolves to a `local` address (loopback, unspecified, link-local, multicast, zone-scoped), even for a listed host. The check reads the addresses at `lookup` and `fetch` resolves the name again, so a host that answers DNS differently between the two can still aim one request elsewhere; what that request can carry and return is under *Stated bounds*, DNS rebinding;
- sends no credentials (no cookies, no `Authorization`) and uses no proxy — a proxy variable in the environment refuses the route with `503 proxy_configured`, because a proxy resolves the name itself and the address check would prove nothing;
- accepts only a 200 `%PDF-` body of at most 10 MiB, within 60 s across every hop, at most 5 redirects.

Extraction runs only in the sandboxed one-shot `__nimbus-pdf-extract` child (`clips/pdf/pdf-extract-runner.ts`): no network, no writes, the runtime's own read paths, a credential-free env (`extensionProcessEnv({})`), 20 s then `SIGTERM` and `SIGKILL`, 512 KiB of output, 500 pages, and one PDF clip at a time across the gateway (`429 busy`). A gateway that cannot confine the child — or runs from a dev tree — refuses with `503 extract_unavailable`; there is no unconfined fallback. Downloads are bounded per verified token at 6 a minute (`pdf-dl:<token fingerprint>`, checked before any address check or ledger row).

**Why:** this is the only clip route that makes the gateway reach the internet on a client's say-so. Without the per-hop check a page could aim the gateway at the owner's LAN or loopback services; without the row before each hop the ledger could not say what the gateway fetched; and a PDF is hostile input, so its parser runs where a parser bug reaches nothing.

**Wired at:**

- `packages/gateway/src/clips/pdf/pdf-fetch.ts` `fetchPdf` — the proxy refusal, the per-hop plan (`pdf-hop.ts`) and address check, `recordClipFetchEgress` before `deps.fetch`, the content-type, magic and size checks (`pdf-body.ts`).
- `packages/gateway/src/clips/pdf/clip-pdf-service.ts` `createClipPdfService` — the busy slot, the proxy and `canConfine` refusals before any download, fetch then extract; built ONCE per gateway by `platform/assemble/clip-pdf-boot.ts` `bootClipPdf` with no `env`, `lookup` or `fetch`, so the process env, the system resolver and the global `fetch` are the ones used (`resolvePdfFetchIo`). A demo-rooted gateway does not mount the route (I41).
- `packages/gateway/src/ipc/http-write-routes/clip-pdf.ts` `runClipPdfRoute` — the bearer and `pdf` scope check (`requireBearerAuth`, `HTTP_ROUTE_AUTH`), the request body, the per-token download limit, the error → status map; `ipc/http-server/write-seams.ts` `buildClipPdfSeam` puts the payload through `validateClipInput` (I32) before `ingestClip`, with the page count and `truncated` only in the internal argument.
- `packages/gateway/src/clips/pdf/pdf-extract-runner.ts` `createPdfExtractRunner` — the per-run sandbox policy (`clip-pdf.<runId>`, `network: []`, `write: []`), `selfSpawn("pdf")`, the bounds; `index.ts` dispatches `ROLE_SENTINELS.pdf` to `clips/pdf/pdf-extract-role.ts` by dynamic import, the only production file that imports `unpdf`.

**Static rules:** **D22 (clip-fetch)** confines `recordClipFetchEgress` to its appender and the fetcher (see I29). **D33(e)** (`checkPdfExtractRoleConfinement` in `scripts/structure-audit/invariants/pdf-extract-role.ts`, rule `pdf-extract-role-confined`; `clips/pdf/pdf-extract-runner.ts` is a `RULE_ANCHORS` entry): the `__nimbus-pdf-extract` sentinel may appear only in `platform/runtime-layout.ts`, and `selfSpawn("pdf", …)` may be called only from `clips/pdf/pdf-extract-runner.ts`; comment-stripped source, test files and anything outside `packages/gateway/src/` not scanned. STATED BOUND, as D33(a): a dynamically composed role string, `selfSpawn(role)` with a variable, a spec reading `ROLE_SENTINELS.pdf` as a property, or an aliased `selfSpawn` evades the text scan; the runner being the only code that starts the child is the real defense.

**Anti-patterns:**

- Passing `env`, `lookup` or `fetch` to `createClipPdfService` from a production path (only tests inject them), or building a second service (the busy slot lives in the instance).
- Fetching a hop before its row is appended, or treating a failed append as a warning.
- Listing a non-public host by implication — a redirect from a public start reaching it, or a `local` address accepted because its name is listed.
- Running the extractor in-process or unconfined when the sandbox cannot confine it.
- Putting an upstream HTTP status in a reply body, or answering an upstream 401/403 with the gateway's own 401/403 (it is `502 auth_required`).

**Enforced by:** `packages/gateway/src/security-invariants/i65-clip-pdf-fetch.test.ts` — wiring: `pdf-fetch.ts` names `recordClipFetchEgress(` before `deps.fetch(`; the route is on `WRITE_ROUTE_ALLOWLIST`, `HTTP_ROUTE_AUTH` maps it to `pdf` and `LEGACY_SCOPES` excludes `pdf`; `ROLE_SENTINELS.pdf` is `__nimbus-pdf-extract` and `index.ts` reaches the role by dynamic import; the runner names `extensionProcessEnv({})`, `network: []` and `write: []`; `unpdf` is imported only by `pdf-extract-role.ts`; `bootClipPdf` calls `createClipPdfService` once, with no `env`, `lookup`, `fetch` or `now`. Behaviour: a public start redirecting to a listed private host appends `authorized` then `blocked`, never sends hop 2 and answers no `host`; a closed ledger db sends nothing; a listed host resolving to `127.0.0.1` is refused; `HTTPS_PROXY` set refuses with no lookup, request or row. `clips/pdf/unpdf-no-eval.test.ts` pins `unpdf` to an exact version and fails if its installed dist contains `new Function(` or `isEvalSupported`. The fetcher, service, runner and route have their own suites under `clips/pdf/`, `ipc/http-write-routes/clip-pdf.test.ts` and `test/integration/http/clips-pdf-route.test.ts`.

**Stated bounds:**

- **DNS rebinding.** As in `safeFetch`, the address is checked at `lookup` and `fetch` resolves again, so a rebinding host could aim one request at a different address between the two. For an unlisted host that request is a bodiless `GET` on port 443 with no credentials; its response must be a `%PDF-` file of at most 10 MiB, it is stored only in the owner's own index, and the caller gets back only `{ id, status, pages, truncated }`. An unlisted hop is always `https:`, so it also rests on TLS certificate validation, which `NODE_TLS_REJECT_UNAUTHORIZED=0` voids. For a LISTED host a rebinding answer at `fetch` time can reach a `local`-class address, over plain `http:` if the entry allows it; the owner's listing of that name is what this rests on.
- **Memory.** The extraction child has no hard memory cap, because the gateway has no mechanism for one on any platform. A decompression bomb can grow the child until the OS refuses an allocation or the OOM killer acts. The gateway process is not the one growing, on Linux the child's raised `oom_score_adj` makes it the preferred victim, and the 20 s clock bounds the duration. A machine-wide memory spike of up to 20 s is possible.
- **Proxies.** A gateway started with proxy environment variables cannot clip PDFs.
- **A file with bytes before `%PDF-`** fails as `not_pdf`.
