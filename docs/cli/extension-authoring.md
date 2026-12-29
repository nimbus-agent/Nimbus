# Writing and publishing extensions

Scaffold, test, evaluate, sign and publish an extension, and run a registry or a trust feed of your own. Part of the [Nimbus CLI reference](../cli-reference.md), which lists every command, the flags they share, the exit codes and the environment variables.

## Connector or extension?

Two different things live under the same command family, and picking the wrong one costs an afternoon.

**Writing a connector** — something that indexes a service into your local index. Use
[`create-nimbus-connector`](https://github.com/nimbus-agent/create-nimbus-connector). Describe the
service in a JSON spec and it emits the whole package: `src/server.ts`, the manifest, the
tsconfig, the package.json, a README and `test/sandbox.test.ts` — plus `src/search-filter.ts` when
the spec declares a search tool.

```bash
bunx create-nimbus-connector --spec ./my-service.spec.json --standalone
cd my-service && bun run typecheck && bun test
```

**Writing your own MCP server** — anything that is not a first-party connector. `nimbus scaffold mcp`
emits a real, tested MCP server (one `echo` tool) that you compile and register; it does not
produce a first-party connector. `nimbus scaffold extension` is kept as an alias.

```bash
nimbus scaffold mcp my_server               # always created at ./my_server/ in the cwd
cd my_server && bun test && bun run build   # the scaffold does NOT change your working directory
nimbus connector add --mcp mcp_my_server -- "$PWD/dist/my_server"
nimbus connector call mcp_my_server echo --input '{"text":"hi"}'   # asks your approval
```

The Gateway handles OAuth, credential storage, sync scheduling, and HITL enforcement either way.
You write the service API integration.

Extensions declare permissions in `nimbus.extension.json`. Every tool call of an extension or of your own MCP server asks for your approval, whatever the manifest's `hitlRequired` says.

## Writing an extension

### `nimbus scaffold mcp <name>`

Scaffold a real, tested MCP server you can register with `nimbus connector add --mcp`. The name is positional (lowercase letters, digits and underscores, 1-62 characters) and the package is always created at `./<name>/` in the current working directory — there is no `--name` or `--output` flag, and the command refuses if that directory already exists. The server is built on `@modelcontextprotocol/sdk` 1.32.0 (the version the CLI itself pins) and exposes one tool, `echo`; the package carries its own test and a `bun run build` that compiles it with `bun build --compile` to `dist/<name>` (`.exe` on Windows), plus a README with the register and call commands.

```bash
nimbus scaffold mcp my_server    # creates ./my_server/
cd my_server && bun test && bun run build
nimbus connector add --mcp mcp_my_server -- "$PWD/dist/my_server"
```

**Compile it; do not register script mode.** A server registered as `bun src/server.ts` cannot run on Windows (Bun fails with `CouldntReadCurrentDirectory` under AppContainer), so the scaffold registers the compiled binary. Neither scaffold is for first-party connectors — those live in the connectors repository (see `docs/CONTRIBUTING.md`).

---

### `nimbus scaffold extension <name> [--publisher <id>] [--from-openapi <path|url> [--max-operations <n>]]`

Scaffold an extension the Gateway can install and run, at `./<name>/` (the command refuses if that directory exists). Unlike `scaffold mcp` it writes a `nimbus.extension.json` (`id` = `<publisher>/<name>` with `--publisher`, else `<name>`; `version` `0.1.0`; `entry` `dist/index.js`; empty permissions; `updateChannel` `stable`; `publisher: { id }` when `--publisher` is given), an MCP server with one `echo` tool (`src/tools.ts`, started unconditionally by `src/server.ts`), its test, and a README with the publish steps. `<name>` is lowercase letters, digits and underscores, starting with a letter or digit (1-62 characters). `--publisher` must match `[a-z0-9][a-z0-9._-]*`, not ending in `.` or `.lock` (max 64 characters), so every scaffolded id is one a registry accepts. The command refuses (exit 2) an id whose service id (`ext_` plus the id) would exceed 62 characters after `ext_`.

`bun run build` is `bun build src/server.ts --target=bun --outfile dist/index.js` — one self-contained JavaScript file, **not** `--compile`: the extension runtime `import()`s the entry with no `node_modules`, and an `import.meta.main` guard would be false there. The id without `--publisher` is not namespaced; the public registry requires a namespaced id.

```bash
nimbus scaffold extension my_ext --publisher acme
cd my_ext && bun install && bun test && bun run build
nimbus extension keygen && nimbus extension sign .
```

#### `--from-openapi <path|url>`: one tool per operation

`--from-openapi` builds the extension from an OpenAPI document instead of the `echo` tool: an MCP server with one tool per operation, no sync handler (an extension, not a first-party connector). `--max-operations <n>` (a positive integer, only with `--from-openapi`) raises the operation cap, which is 200: a document with more operations is refused unless the cap is raised. AsyncAPI is not read: it describes message channels, not request and response tools.

```bash
nimbus scaffold extension petstore --publisher acme --from-openapi ./openapi.yaml
nimbus scaffold extension petstore --from-openapi https://example.com/openapi.json --max-operations 400
```

**What is written.** Under `./<name>/`: `nimbus.extension.json` (`permissions.network` set to the hosts below, and a `credentials` entry for each credential an operation uses), `package.json`, `.gitignore`, `src/server.ts`, `src/operations.json` (the operation table), `src/request.ts`, `src/tools.ts`, `src/tools.test.ts` and a `README.md` listing the operations, credentials, skipped operations, shortened names, unsupported schemes and warnings. The operation table is data: every value taken from the document is written into `src/operations.json` (with `JSON.stringify`, at most 50 MiB) and into the README as Markdown code spans, with control and bidirectional-text characters stripped (the printed lines are stripped the same way); `src/request.ts` and `src/tools.ts` are fixed code, so a hostile document cannot put code in them. To change what a tool sends, edit the table.

**Input.** OpenAPI `3.0.x` or `3.1.x`, JSON or YAML. A Swagger 2.0 document is refused (`Swagger 2.0 is not supported; convert it to OpenAPI 3 first (for example with swagger2openapi)`), as is one with no `openapi` string. Only local `$ref`s (`#/...`) are resolved; percent-decoding and `~0`/`~1` follow RFC 6901 order, the segments `__proto__`, `constructor` and `prototype` are refused, an external `$ref` is refused naming its pointer, a cycle is cut at depth 8 with a warning, and one run resolves at most 1,000,000 nodes (a string counts one node per 64 characters, so a long string referenced many times is not free). A `__proto__` key in a schema, or a parameter named `__proto__`, is dropped with a warning: a bundled build inlines the table as an object literal, where that key would vanish.

**Hosts.** Each operation uses the first usable `https` server of its own `servers`, else of its path item's, else of the document's (server variables replaced by their defaults). A server is skipped with a warning when it is not `https`, carries credentials (userinfo), has a query or fragment, is an IP literal (v4 or v6), is `localhost`, `*.local` or `*.localhost`, or is a host the manifest rules refuse. An operation with no usable server is skipped. The manifest's `permissions.network` lists only the hosts of servers that generated operations use, written as `host` for port 443 or no port, else `host:port`, deduplicated and sorted. A document with no usable server is refused (`the document names no https server the extension could call`).

**Tools.** The tool name is the `operationId` lower-cased to `[a-z0-9_]`, else `<method>_<path segments>`; a clash gets `_2`, `_3`; a name is cut to fit the 64-character limit with the extension's service id and the cut is listed in the output. The input schema holds the path, query and header parameters (a name used in two places is prefixed with its location) plus `body` for a JSON request body (`application/json` or `+json`). The `Accept`, `Content-Type` and `Authorization` headers, any header that would redirect or reframe the request (`Host`, `Cookie`, `Connection`, `Content-Length`, `Transfer-Encoding`, `TE`, `Upgrade`, `Keep-Alive`, `Expect`, `Proxy-*`), any header name that is not an RFC 7230 token, and any parameter that duplicates the credential are dropped with a warning. An operation whose path has a literal `.` or `..` segment (also spelled `%2e`), a literal space (write it `%20`), a backslash, or a control character such as a tab or newline is skipped: the URL parser reads `\` as `/`, drops tabs and newlines and trims a trailing space before it resolves `..`, so such a path could climb out of the server's base path. A skipped operation leaves only its skip reason, not the warnings it raised. The description is the `summary`, else the `description`, cut at 512 characters. A required non-JSON body (form or multipart) generates the tool, lists it in the README, and the tool refuses every call; an optional non-JSON body is sent without a body.

**Credentials.** An `apiKey` in a header or the query and an `http` bearer scheme each become one credential; `http` basic becomes `<scheme>_user` and `<scheme>_password`. Only credentials an operation uses are declared. Each operation uses the first alternative of its own `security` (else the document's) that names exactly one supported scheme; multi-scheme alternatives are passed over, and if none qualifies and none is the anonymous `{}`, the tool is generated without a credential and a warning is printed; `oauth2`, `openIdConnect` and cookie `apiKey` schemes, and an `apiKey` in a header that would redirect or reframe the request (`Host`, `Cookie`, `Connection`, `Content-Length`, `Transfer-Encoding`, `TE`, `Upgrade`, `Keep-Alive`, `Expect`, `Proxy-*`) or whose name is not an RFC 7230 token, are not supported and are listed in the README; an `apiKey` in `Authorization` (or any other token-named header) is supported. Set each with `nimbus extension credential set <id> <name>`. The README and the printed output name the hosts each credential is sent to (`credential <name> is sent to: <host>, …`).

**What a generated call does.** The URL is the server (a base path such as `/v1` is kept) plus the path, with each path parameter percent-encoded; a filled path with a `.` or `..` segment (including one composed from several values, or spelled `%2e`) is refused, as is a path in the table with a space, backslash or control character (the table can be edited by hand), a missing required parameter is refused before any request, a URL that would leave the server's own base path (such as `/v1`) is refused whatever the parser normalised, and a URL whose host is not in the table's host set is refused. The credential is read from the environment variable the manifest names; a value with a character an HTTP header cannot carry (outside printable ASCII) is refused without being quoted. A header parameter from the dropped list above is refused at call time too, since the table can be edited by hand. A tool's error output quotes only the extension's own refusals; any other failure reads `the request could not be sent (<error name>)`, because such an error's message can quote a header value. The request uses `redirect: "manual"`, so a redirect never carries the credential: a 3xx answer returns its status and the `Location` origin and path as text (never its query or fragment), and 304 answers `HTTP 304 not modified`. The timeout is 30 seconds, a JSON request body is capped at 10 MiB, and a response is read up to 262,144 bytes and returned as text cut at 65,536 characters (never inside a surrogate pair) with a `[truncated]` marker.

**Output and exit codes.** A refused input (a document it cannot read, parse or use, a cap exceeded, a clash it cannot resolve) prints the reason and exits `2` with nothing written; warnings, skipped operations, shortened names and credential hosts are printed after the summary line. An existing target directory is refused the same way (exit `2`), including one that appears while a URL is being fetched. The command validates the generated manifest with the registry's own parser.

**Stated bounds.**

- A URL is fetched by the CLI itself, not the Gateway: the fetch is not in the egress ledger and the air-gap setting is not consulted. It accepts `https:` only, follows at most 5 redirects (each `https:`), reads at most 10 MiB and gives up after 30 seconds. A query string is kept out of error messages.
- No eval suite is generated: evals run with no network (invariant I49), so every call would fail there. Once tools answer without the network, record a suite with `nimbus eval --package . --record <inputs.json>`.
- The scaffold only generates code. Each call of the resulting `ext_*` tool asks the owner (invariant I42), and the extension runs only after `nimbus extension approve`.

---

### `nimbus test`

Validate an extension's `nimbus.extension.json`, followed by the extension's own `bun test` suite. The manifest is checked with the parser `nimbus extension install` and the registry use (so a `nimbus scaffold extension` package passes as scaffolded; a `--publisher` package is checked without its signature, which is added at publish time); a manifest in the older connector shape (`displayName`, `hitlRequired`, `minNimbusVersion` or `runtime`) is checked against the `@nimbus-dev/sdk` contract instead. The tests run under Bun: from the compiled `nimbus` binary, `bun` must be on PATH, and a missing one is reported plainly.

```bash
nimbus test                     # In extension root directory
nimbus test ./nimbus-my-connector
```

### `nimbus eval --package <dir> [--suite <file>] [--json]` / `nimbus eval --package <dir> --record <inputs.json> [--out <file>] [--force] [--json]` / `nimbus eval --extension <id> [--json]` / `nimbus eval --installed [--threshold <n>] [--json]`

Run an extension package's eval suites (`evals/*.eval.json`) against its own MCP tools, in the sandbox, and print the score. Gateway-free: no running gateway, no Vault, no index. The CLI runs the gateway executable's `__nimbus-eval` role, which loads the package (the manifest must parse under the install rules; a signed manifest must verify against the key it carries, and an unsigned author directory is allowed; a starter pack has no code and is refused), stages a copy of its package file set, and runs each case in suite order, one at a time.

The extension runs with **no network, no write access and no credentials** (invariant I49): whatever `permissions.network` and `credentials` its manifest declares are not granted. A server that will not start without its credentials is an eval error, so cases must run offline. Each case has a 30 s limit and the run 10 minutes; after a case times out, it fails and the run continues on a fresh server from a fresh copy. A server that exits in the middle of a call is restarted once by the MCP client, in place, and the call retried: if it crashes again the case fails `crash` and the run continues on a fresh server from a fresh copy; if the retry answers, the case is scored on that answer. `--suite` takes the suite's path inside the package (`evals/basic.eval.json`; `evals\basic.eval.json`, `./evals/...` and an absolute path inside the package are accepted). With `--json`, an eval error is printed as a JSON document on stdout too — the role's own `{ "ok": false, "error": { "code", "message" } }`, or one the CLI writes when there is no document (`ERR_EVAL_LAUNCH`, `ERR_EVAL_WALL_CLOCK`, `ERR_EVAL_OUTPUT_TOO_LARGE`, `ERR_EVAL_NO_DOCUMENT`) — and the exit code is still 2. On Windows the sandbox helper is required, on Linux bubblewrap; without them the eval is refused, never run unconfined.

`--suite <file>` runs one suite (a path under `evals/`). `--json` prints the role's document verbatim: `{ "ok": true, "extensionId", "version", "report" }`, where `report` holds the score, the case counts and one result per case. The text form prints a line per suite, each failing case with its reason, and `score N/100 (passed of cases cases)`.

Exit code `0` when the eval ran, whatever the score; `2` on a usage error or an eval error (bad suite, sandbox unavailable, the server failed to start, a run over its limit), printed as `eval failed: ERR_EVAL_*: detail` with the last 64 KiB of the extension's stderr.

**`--record <inputs.json> [--out <file>] [--force]`** writes a golden suite from the package's own replies. It needs `--package` and cannot be combined with `--suite`, `--extension` or `--installed`; `--out` and `--force` need `--record`. The inputs file is JSON you write by hand, at most 1 MiB: `{ "format": 1, "name": "golden", "cases": [{ "name": "list", "tool": "notes_list", "input": {} }] }`. It has the shape of a suite without `expect`, under the same caps (at most 200 cases, unique case names). It is UTF-8; one leading BOM (which Windows PowerShell 5.1 writes by default) is accepted here, though a suite file must have none. `--threshold` and `--yes` cannot be combined with `--record`. The role starts the package's server TWICE in the I49 sandbox (no network, no write, no credentials, the same limits as scoring), makes every call in both, and the role, inside that sandboxed eval process, turns the two sets of replies into expectations. Only the generated suite leaves it, and the suite holds reply text verbatim: the whole reply for an `exact` expectation, and every value that did not change between the runs for a `json-match` one, so review it as you would any data the package returned before committing it. The CLI re-validates the suite it returns and writes the file, by a temp file in `evals/` that is linked or renamed into place, so a killed run never leaves a partial suite, and the next `--record` removes any temp file such a run left:

- identical replies become an `exact` expectation;
- replies that differ but are JSON of the same shape become a `json-match` expectation: the values that differ are replaced by `{"$type": ...}` markers (a type check), objects keep only the keys both runs shared, and a key beginning with `$` is escaped with `$$`;
- anything else is SKIPPED and named: `the tool call failed`, `its error flag differed between the two runs`, `its reply was too large to record`, `its reply was nested too deeply to record`, `a value changed type between runs`, `its reply changed shape between runs`, `its reply changed between runs and is not JSON`, or `the generated expectation did not match its own replies` (every case is checked against both runs before it is kept). A case that would push the file over 1 MiB is skipped as too large. A skipped case is not written. A reply that is only an empty object or array, or a pattern that is only a type marker, would accept almost any reply, so that case is skipped as changing shape.

`--out` defaults to `evals/golden.eval.json`. It must be relative, stay inside the package and be a file directly in `evals/` named `<name>.eval.json`; it may not contain `:` or control characters or name a Windows reserved device (`CON`, `NUL`, `COM1` ...), and `evals/` may not be a symlink or a file. An existing target is refused without `--force`; with `--force` it is replaced atomically (only a regular file). Recording is also refused when the package's other valid suites plus the inputs' cases would exceed 20 suites or 200 cases. All of these are refused before anything is spawned (`ERR_EVAL_RECORD_REFUSED`), and nothing is written unless the role answered. Refused where sandboxing is unavailable, like every eval.

On success the text form prints `wrote evals/golden.eval.json: N cases recorded, M skipped`, one line per skipped case, and a fixed note: `these expectations are what the package answered offline, with no credentials and no network: review them before committing`. `--json` prints the role's document with a `written` path. The expectations record what the package answered offline; they are not a recording of the upstream service and say nothing about whether the service still answers as they do. Review the file, then commit it: it is then an ordinary suite that `nimbus eval --package` runs. Exit code `0` when the suite was written, `2` on a usage error, a refusal, an eval error or a write failure (`ERR_EVAL_RECORD_WRITE`).

**`--extension <id>`** evaluates an extension you have INSTALLED, through the running gateway (`extension.eval`). The gateway first checks the installed copy exactly as it would before running it (its files against the install record, the publisher signature, any registry block), without needing or creating a run approval; then it asks you ONCE, at this terminal, to approve the evaluation (the prompt names the extension, its version and its case count, and says it runs with no network and no credentials); then it checks the files again and runs the suites in the sandbox, with the same limits and scoring as `--package`. The approval is yours alone: a delegate can never answer it. There is no `--yes`, and a non-interactive terminal is refused before the gateway is contacted. `--suite` cannot be combined with `--extension`. Declining prints `eval failed: ERR_EXTENSION_EVAL_NOT_APPROVED` and nothing runs; an extension whose files changed after you approved is refused with `ERR_EXTENSION_EVAL_CHANGED`. `--json` prints the gateway's result entry, `{ "id", "version", "ok": true, "report" }` or `{ "id", "version", "ok": false, "error": { "code", "message" } }`. Evaluating grants the extension nothing: it still needs `nimbus extension approve` to run. With `[extensions] runtime = false` in `nimbus.toml` the gateway refuses with `ERR_EXTENSION_EVAL_RUNTIME_DISABLED` and does not prompt (the gateway-free `--package` does not read that switch). Names and messages that come from the extension, a registry or the gateway are printed with C0/C1 control characters and DEL removed (line and paragraph separators and bidi controls are not removed in this output yet); `--json` prints them as JSON strings, which escape C0 controls but not C1 characters. If you close the terminal after approving, the evaluation still runs to its end in the gateway. Refused over LAN and on a `--demo` root. Exit codes as for `--package`.

```bash
nimbus eval --package ./my-extension
nimbus eval --package ./my-extension --suite evals/basic.eval.json --json
nimbus eval --package ./my-extension --record ./inputs.json
nimbus eval --package ./my-extension --record ./inputs.json --out evals/golden.eval.json --force
nimbus eval --extension acme.notes
nimbus eval --installed
nimbus eval --installed --threshold 10 --json
```

**`--installed [--threshold <n>]`** evaluates every enabled, non-starter-pack installed extension in one run, behind ONE owner approval (the same `extension.eval` approval as `--extension`, listing each extension). It is terminal-only: there is no `--yes`, and a non-interactive terminal is refused before the gateway is contacted. Like `--extension`, it needs an interactive terminal for both input and output, `--json` included, so its output cannot be piped or redirected (the approval is answered at the terminal). It cannot be combined with `--package`, `--suite` or `--extension`. One run evaluates at most 50 extensions (`ERR_EVAL_TOO_MANY_EXTENSIONS`; use `--extension <id>`). An extension that declares no eval suites reports `no eval suites`. The CLI's IPC budget is 6 hours; 50 extensions at the gateway's per-run limit could take longer, and the call then fails `ERR_EVAL_IPC`.

After the evaluation, each local score is compared with the score the extension's source registry signed for the SAME version. When there is none the row says `no registry score: <reason>`: `local install`, `version not in the registry`, `not evaluated`, `invalid score`, or `registry unreadable`. (`registry.info` checks the NEWEST version's manifest, so a missing or bad newest manifest makes an older evaluated version's score `registry unreadable`; this never affects the exit code. A row without suites or with an eval error is never compared, and the registry is not asked about it.) `--threshold` is a whole number from 0 to 100, default 5; a row is a `REGRESSION` when the registry's score minus the local score is greater than the threshold. **The comparison needs a registry that publishes scores, and none does today:** the official registry in `nimbus-mcp-servers` publishes through its own script, not the registry action's workflows, and its one extension (Readwise) has no eval suites, so every evaluated row currently reads `no registry score` until a registry adopts them.

The text form is a table (`id`, `version`, `local`, `registry`, `delta`, `status`) and a `threshold N: M regression(s) in K compared` line (K is the number of rows that had both a local and a registry score); eval error details go to stderr. `--json` prints a single document, `{ "threshold", "results": [...] }` (also when nothing is installed to evaluate), and a whole-run failure prints `{ "ok": false, "error": { "code", "message" } }`. Exit code `2` on an eval error, a usage error, a denial, an IPC failure, a bad gateway answer, or more than 50 extensions, else `1` if any row is a regression, else `0` (2 over 1 over 0).

---

### `nimbus extension keygen [--out <path>] [--force]`

Generate a new Ed25519 keypair for signing extension manifests. The private key is saved to `~/.nimbus/publisher-key` (or `<path>`) with `0600` permissions. The public key (base64) is printed to stdout and saved beside the private key as `<path>.pub`, the file `nimbus extension install <dir> --publisher-key` takes. Use `--force` to overwrite existing key files.

```bash
nimbus extension keygen
nimbus extension keygen --out ./my-publisher-key
```

---

### `nimbus extension sign <ext-dir> [--key <path>]`

Sign an extension manifest (`nimbus.extension.json`) in the specified directory using the private key at `~/.nimbus/publisher-key` (or `<path>`). The `signature` field is injected directly into the manifest file.

If the manifest has a `publisher` with an `id` but no `key`, `sign` fills `publisher.key` with the public half of the signing key before signing (what `nimbus scaffold extension --publisher <id>` leaves for you). If `publisher.key` is already set and is not the signing key's public half, `sign` refuses with exit code 2 and prints both key fingerprints, leaving the file untouched; it never re-keys silently. A manifest with no `publisher` is signed as before.

`sign` also refuses a malformed `funding` or `license` (see [Manifest fields `funding` and `license`](#manifest-fields-funding-and-license)): it exits `2`, prints `manifest <field> is invalid: <reason>; fix it before signing` and leaves the file untouched.

```bash
nimbus extension sign ./nimbus-my-connector
nimbus extension sign ./nimbus-my-connector --key ./my-publisher-key
```

---

### `nimbus extension pack <dir> --out <file>`

Pack an extension directory into the `.tgz` a registry publishes, using the same deterministic packer as `nimbus registry maintain add`. Offline: no gateway, no network, no key. The package file set is `nimbus.extension.json`, everything under `dist/` and `evals/`, and top-level `README*`/`LICENSE*`. It prints the path and the SHA-256 of the bytes it wrote.

Exit code `2` for a usage error or a refusal: no `--out`, an `--out` that already exists (it is never overwritten), a `<dir>` that is missing or not a directory, a directory with no `nimbus.extension.json`, or a tree the packer refuses (a symlink in the package file set, say).

Pack once and hand the file on. The same tree gives the same bytes within one runtime, but Node and Bun gzip it differently, so a directory packed by the registry action (Node) and by `maintain add` (Bun) never hashes alike. The order for a registry that publishes with `maintain add` is in [registry-hosting.md](../registry-hosting.md#eval-scores). Sign first: the publisher signature is part of the hashed bytes.

```bash
nimbus extension pack ./nimbus-my-connector --out ./package.tgz
```

---

### `nimbus extension key rotate|revoke`

Write a signed publisher trust statement to a file. Offline: no gateway, no network. Key files are the `nimbus extension keygen` format (base64 of a 32-byte seed); a seed is never printed, and messages name key files and public fingerprints only.

- `rotate --from <old key file> --to <new key file> --publisher <id> [--out <file>] [--force]` writes a `key.rotate` signed by the OLD key: "my next key is the new one". Once it reaches a user's machine (in a registry index, or the trust feed), installs and updates signed by the new key apply without a key-conflict prompt. `--from` and `--to` must be different keys.
- `revoke --key <key file> --publisher <id> --reason <text> [--out <file>] [--force]` writes a `key.revoke` signed by the key it revokes. Revocation is permanent: installed code signed by that key, or by a key rotated from it, stops running until the owner re-approves it, and a rotation FROM a revoked key is never honoured. A publisher who has lost the key cannot revoke it this way; Nimbus or the registry maintainer can.

The file defaults to `./<statement id>.json` and is never overwritten without `--force`. The command prints the path, the statement id and the fingerprints. A rotation goes with the first publish signed by the new key (`nimbus extension publish … --statement <file>`), in the SAME pull request. A revocation of your current key cannot ride a publish (that key can no longer publish, and a revoked key never rotates), so `revoke` tells you to deliver it as `statements/<statement id>.json` in a pull request of its own, which the registry admits. Seeds are zeroed in memory after signing. Exit code `2` for a usage error or a refusal (a key file that is not a 32-byte seed, a malformed publisher id, a reason over 500 characters).

```bash
nimbus extension keygen --out ./publisher-key-2
nimbus extension key rotate --from ~/.nimbus/publisher-key --to ./publisher-key-2 --publisher acme
nimbus extension sign . --key ./publisher-key-2
nimbus extension publish . --registry-repo nimbus-agent/extensions --statement ./<statement id>.json
```

---

### `nimbus extension publish <dir> --registry-repo <owner/repo> [--clone <path>] [--channel stable|beta] [--statement <file>]... [--no-pr]`

Open a pull request that adds a signed extension to a git-repository registry on GitHub. No gateway, no Vault and no token: `gh` owns GitHub authentication and Nimbus never reads it.

1. Packs the package file set of `<dir>` (`nimbus.extension.json`, everything under `dist/` and `evals/`, top-level `README*`/`LICENSE*`) and validates it with the same rules the registry's own check runs: the manifest, the publisher signature, the entry inside `dist/`, the caps, and, against the registry's published state, that `<id>@<version>` is new and that the manifest is signed by the publisher's CURRENT key: the one key that every key the index binds to the publisher leads to through `key.rotate` statements, not revoked there. A new publisher may use any key the index does not revoke. Otherwise it refuses `ERR_REGISTRY_PUBLISHER_KEY_CONFLICT` naming the case (superseded: sign with the current key; a fork; or an unrelated key: include the `key.rotate` with `--statement`), or `ERR_REGISTRY_PUBLISHER_KEY_REVOKED`.
2. Reads that state from the registry's `gh-pages` branch: the signed `index.json` (verified against its own root key first) and the registry's rules: the stricter of the `nimbus-registry.json` on `gh-pages` and on the default branch, exactly as the registry's check reads them (a namespace requirement on either applies; absent from both means no id namespace is required). A registry with no `gh-pages` branch is refused as not initialised.
3. Works in a shallow temp clone (`git clone --depth 1 --no-single-branch`), or in `--clone <path>`, an existing clean clone whose `origin` must be the registry (`https://github.com/<owner/repo>` or `git@github.com:<owner/repo>`; anything else is refused). A branch `publish/<id>/<version>` that already exists there is refused, as is a version already present under `extensions/` on the registry's default branch (waiting to be signed).
4. On a new branch `publish/<id>/<version>` writes exactly `extensions/<id>/<version>/manifest.json` (the signed bytes, verbatim), `package.tgz` and `publish-request.json` (`id`, `version`, `channel`, `publisherFingerprint`; `--channel` defaults to `stable`) plus `statements/<statement id>.json` for each `--statement`, and commits them with `core.autocrlf=false`, so a Windows checkout cannot change the committed bytes. Your own git identity is used; a fallback is passed only when git has none.
5. When `gh` is installed and signed in (`gh auth status`), forks the registry (`gh repo fork --remote --remote-name fork`, with no repository argument, run inside the clone whose `origin` was verified to be the registry; or reuses an existing `fork` remote), pushes the branch to the fork and runs `gh pr create`. It always opens the pull request from a fork and never pushes to the registry directly; `gh` cannot fork a repository you own personally, so such an owner publishes with `--no-pr` and pushes the printed branch to `origin` by hand. Otherwise, or with `--no-pr`, it prints the branch, the clone path and the exact `git push` / `gh pr create` commands, and keeps the clone.

`--statement <file>` (repeatable) adds a publisher-signed `key.rotate` or `key.revoke` from `nimbus extension key`. Each file is admitted by the same rule the registry's sign job applies before validation runs: it must be signed by the key it concerns, name a publisher with an extension in the index, and be signed by a key the index binds to that publisher, directly or through rotations. A rotation from a revoked key (including one revoked in the same batch), a fork (two rotations from one key to different keys), a rotation back to an already reached key and a statement over the caps (20 rotations and 50 statements per publisher, 1,000 statements per index) are refused. The first version under a new key of an existing extension must be on the stable channel, so a default install keeps working. A statement already in the index is accepted and not added again. One that the registry would not admit refuses the publish. When the manifest is signed by a different key than the one the index still binds to the publisher's OTHER extensions, `publish` names those extensions: a client that trusts only the new key sees them as a key conflict until each is republished under it.

After a rotation, versions signed by the earlier key stay listed but can no longer be installed from the registry by explicit version: the index entry now names the new key, and the gateway requires the manifest key to equal it. Installed copies keep running.

Every refusal happens before any branch, file or commit is written. Exit code `2` for a usage error or a refusal (registry refusals print `ERR_REGISTRY_*: detail`), `1` for a failed `git`/`gh` command or anything unexpected.

```bash
nimbus extension publish . --registry-repo nimbus-agent/extensions
nimbus extension publish . --registry-repo nimbus-agent/extensions --channel beta --no-pr
```

#### Manifest fields `funding` and `license`

Two optional fields in `nimbus.extension.json` say how to support the author and under what terms the code is offered.

- `funding`: 1 to 8 entries, each `{ "url": "<https url>", "label": "<text>" }`. The `url` is required: `https`, with a host, no user name or password, at most 2048 characters, and no control, bidirectional-control or whitespace character. The `label` is optional, 1 to 64 characters, with no control or bidirectional-control character. No other key is allowed in an entry, and no two entries may share a `url`.
- `license`: an SPDX license expression (for example `MIT` or `Apache-2.0 OR MIT`), at most 128 characters, using only plain spaces (U+0020), with none leading or trailing.

A malformed field is never a manifest error at runtime: every gateway ignores it and `info` shows `(invalid, ignored)`. `publish` and the registry action's publish check refuse it with `ERR_REGISTRY_MANIFEST_INVALID`, and `sign` refuses it with exit code `2` and its own message, `manifest <field> is invalid: <reason>; fix it before signing`; each names the field and the reason, so a malformed field cannot reach a registry through Nimbus's own tools. Stated bound: a registry still running an older registry action does not make that check, so it can sign a manifest with a malformed field; every gateway then ignores the field. Nimbus never verifies that a link works or that a license is true.

---

### `nimbus extension clone <id> [--registry <name>] [--version <v>] [--into <dir>] [--publisher <id>] [--json]`

Writes an editable copy of a published extension. The gateway fetches the package through the same verified chain as a registry install (the pinned root key, the sequence floor, the index hashes, the index-named publisher key's signature, and any takedown or revocation block) and stages it; this command checks the staged file, unpacks it and copies the package files into `--into`. Nothing is installed, no approval is asked, and no extension row is written. `<id>` is the published id (`publisher/name`); without `--version`, clone takes the newest stable version that nothing blocks; there is no `--channel`, so a beta needs `--version`. Without `--registry`, the id is looked up across your added registries plus the built-in one (the built-in is skipped under an air gap); an id that two of them carry is refused as `ERR_REGISTRY_AMBIGUOUS`, and so is a bare id while any of them could not be read, since the unreadable one might carry it. Pass `--registry <name>` to look in one registry only.

`--into` defaults to `./<name>` (the part of the id after the last `/`). It must not exist: any existing path (an empty directory, a file, a symbolic link) is refused with exit `2`, and so is a parent that does not exist. Clone creates the directory, and removes it again if writing the copy fails.

The copy holds the package's files and a rewritten `nimbus.extension.json` without `signature` and `publisher`, plus `CLONED_FROM.md`, which records the original id, version, channel, registry, publisher id and key fingerprint, whether the publisher is a verified publisher, the time of the clone and, when the manifest declares a `repository`, a `Repository:` link. `--publisher <id>` rewrites the manifest's `id` to `<id>/<name>` and sets `publisher` to `{ "id": "<id>" }`; without it the copy keeps the original `id` and has no publisher. With `--publisher`, the manifest's `funding` is removed too (the links are the original publisher's), and the output prints `Funding links were removed; add your own before you publish.` after the `Source` line; without `--publisher` the copy keeps `funding` as published. A package carries built `dist/`, not source: the copy is built JavaScript, and when the package names a repository the output prints `Source: https://github.com/<repository>`, otherwise `This copy is built JavaScript (dist/); the package names no source repository.`

Next steps, printed last. With `--publisher`: `Sign it first: nimbus extension keygen (once), then nimbus extension sign <dir>`. Without it: `Install it unsigned with: nimbus extension install <dir>` and `(refused while <id> is installed: remove it first or clone with --publisher)`. Either copy runs only after `nimbus extension approve`.

**Licence.** Clone never refuses on a licence. It prints a `License:` line (`License: not declared`, `License: (invalid, ignored)` or `License: <expression>`) and, when the licence is absent, malformed or names an id that is not OSI-approved, a `Warning:` line ending `make sure the licence lets you modify and redistribute this code.` The OSI list is a curated 43-id subset baked into `registry-format`, so an OSI licence missing from it also only warns.

**Publisher key.** Clone makes no publisher-key decision and stores no key: nothing it produces is installed or run under the original publisher. The signature is still verified against the key the index names; the key's fingerprint and verified-publisher status are printed (`Original publisher: <id> (key <fingerprint>), Verified publisher: @<github>` or `Unverified publisher`).

**Shared writes.** The fetch advances the registry's anti-rollback sequence and appends registry egress ledger rows, as an install does. The gateway stages the archive in `<dataDir>/registry-clone-staging/c-*/package.tgz`; the CLI removes it after reading, and the gateway sweeps staged directories older than one hour on the next clone. `registry.cloneSource` is CLI-only, LAN-refused with the whole `registry` namespace, and not renderer-callable.

`--json` prints one object: `id`, `version`, `registry`, `into`, `publisherId`, `keyFingerprint`, `verifiedPublisher` (`{ github, verifiedAt }` or `null`), `license`, `licenseWarning`, `repository` (each a string or `null`), `newId` (`null` without `--publisher`) and `fundingRemoved` (`true` only when `--publisher` removed a declared `funding`).

**Package layout.** Clone accepts packages laid out as `nimbus extension pack` and `nimbus extension publish` build them, with `nimbus.extension.json` at the archive root. A package laid out any other way (the manifest one directory deep, or under a legacy file name, which `nimbus extension install` also accepts) is refused with exit `1` and the `ERR_REGISTRY_MANIFEST_INVALID` message `package has no nimbus.extension.json at its root`, before `--into` is created.

Exit code `0` for success. Exit code `1` for a refused or failed clone (a registry refusal, `ERR_REGISTRY_*`, a takedown or revocation block (`ERR_EXTENSION_TAKEN_DOWN`, `ERR_EXTENSION_KEY_REVOKED`), a staged package that cannot be read or changed, a package whose manifest names another id). Exit code `2` for a usage error, an unusable `--publisher` or id, or an `--into` that exists or has no parent directory.

```bash
nimbus extension clone acme/notion-tasks
nimbus extension clone acme/notion-tasks --version 1.2.0 --into ./my-tasks --publisher me
```

## Running a registry or a trust feed

### `nimbus registry maintain init|add|remove|revoke-key|takedown|set-report-url|set-liveness-key`

Offline commands (no gateway, no network) that build a signed static extension registry: a folder holding a signed `index.json` plus `extensions/<id>/<version>/{manifest.json,package.tgz}`. The root key is a file containing base64 of the 32-byte Ed25519 seed (the format `nimbus extension keygen` writes), default `~/.nimbus/registry-key`, mode 0600.

- `init <dir> [--key <path>] [--force]` generates the root key, creates `<dir>/extensions/`, writes a signed empty index at `sequence` 1 and prints the root key and fingerprint. Refuses to overwrite an existing key or index without `--force` (exit 2).
- `init <dir> --github [--liveness-key <path>] [--action-ref <40-hex>] [--site <path>] [--default-branch <name>] [--no-publisher-namespace] [--key <path>] [--force]` instead writes a ready-to-push GitHub registry repository. Into `<dir>` (the default branch) it writes the workflows `registry-check.yml`, `registry-sign.yml` and `registry-liveness.yml` under `.github/workflows/`, `nimbus-registry.json` (`requirePublisherNamespace: true` unless `--no-publisher-namespace`), a `README.md` on publishing and approving signing runs, `extensions/.gitkeep` and `extensions/.gitattributes` (`* -text`), and NO `index.json`. Into `--site` (default `<dir>-site`; the `gh-pages` branch) it writes the signed empty `index.json`, a copy of `nimbus-registry.json`, an empty `.nojekyll` (so GitHub Pages' Jekyll does not drop paths that start with `_` or `.`) and a `.gitattributes` of `* -text` (so git never rewrites signed bytes); the sign action builds each site commit on the previous site tree, so both survive every sign run. `<dir>` and the site folder may not contain each other, and the `--key` path may not be inside either (all refused before any key is generated). `--default-branch` (default `main`; letters, digits, `.`, `_`, `-`, `/`, with git's ref-format restrictions) sets the branch filter of all three workflows. The check workflow runs on `pull_request` to that branch with `contents: read`, no secrets, full history and no persisted credentials, so the registry repository must be public (the sign workflow's score job also fetches without credentials, and in a private repository it fails and skips every sign run); the sign workflow runs on a push to that branch and on `workflow_dispatch`, in the `registry-signing` environment, with `contents: write` and `concurrency: registry-sign`, passing the environment secret `NIMBUS_REGISTRY_ROOT_KEY` as the action's `root-key`; its `sign` job needs a `score` job (`contents: read`, no environment, no secrets, no persisted credentials) that starts the server of every unsigned version that is not a starter pack, to list its tools, and runs the eval suites of those with `evals/`, with the pinned release's `nimbus-gateway-linux-x64` (checked against its `SHA256SUMS` line) and hands `scores.json` to `sign` as an artifact, which `sign` downloads into `${{ runner.temp }}/registry-scores`, outside its checkout, and the check job scores the pull request's version the same way and passes the action no token (see [registry-hosting.md](../registry-hosting.md#eval-scores)). Both reference the registry action as `nimbus-agent/Nimbus/packages/github-actions/registry-action@<40-hex>  # v<version>`, pinned to the commit this release was built from; `--action-ref` overrides it, and a development build (no embedded release commit) refuses `--github` without `--action-ref`. Every `uses:` is SHA-pinned. It prints the root key fingerprint and the owner's next steps, and never the root key itself: the steps include the command that stores the key file as a secret of the `registry-signing` environment (`gh secret set NIMBUS_REGISTRY_ROOT_KEY --env registry-signing --repo <owner>/<repo> < '<keyfile>'`, plus a PowerShell form using `Get-Content -Raw`), which `--env` matters for because a repository-level secret is not gated by the environment's required reviewers, and protecting `gh-pages` against force-push and deletion while still letting the workflow's `GITHUB_TOKEN` push. The steps push `gh-pages` first and the default branch LAST, after the environment and its secret exist: that push starts the first sign run, and pushed earlier that run fails and GitHub auto-creates `registry-signing` with no required reviewers. `--github` also generates a liveness key (default `~/.nimbus/registry-liveness-key`, mode 0600; `--liveness-key <path>` sets it), writes its public half into the signed index as `livenessKey`, and prints its fingerprint. It refuses a liveness key path inside either folder, the root key's file, or an existing file without `--force`. `registry-liveness.yml` runs weekly (Mondays 05:23 UTC) and by hand: a `check` job with no environment and no secret (read-only contents; it runs extension code) and a `sign` job in the `registry-liveness` environment that holds only `NIMBUS_REGISTRY_LIVENESS_KEY` and writes only `liveness.json` to `gh-pages`. Only the `check` job downloads a gateway, the latest Nimbus release, resolved when the job runs and checked against its `SHA256SUMS`; the `sign` job takes that version from the `check` job's output. The owner's next steps add creating `registry-liveness` with no required reviewers (a leaked liveness key can only publish false dated check lines; it cannot sign the index) and storing the liveness key as that environment's secret. What the jobs check, and their bounds: [registry-hosting.md](../registry-hosting.md#liveness-checks). On Windows the CLI sets no ACL on the key file, which inherits its folder's permissions: keep it under your user profile (the default location), never on a shared or synced path. It refuses an existing target file without `--force`, and an `index.json` in `<dir>` always. Nothing is pushed.
- `add <dir> <package.tgz|extension-dir> [--channel stable|beta] [--statement <file>]... [--scores <scores.json>] [--key <path>]` packs a directory deterministically (only the package file set: `nimbus.extension.json`, everything under `dist/` and `evals/` (a starter pack may not carry `evals/`), top-level `README*`/`LICENSE*`) or takes a `.tgz` with `nimbus.extension.json` at its root, then validates it through the same `validatePublish` rules `extension publish` and a registry's own check use: an id a registry can serve (every `/` segment matches `[A-Za-z0-9][A-Za-z0-9._-]*` and does not end in `.` or `.lock`, else `ERR_REGISTRY_MANIFEST_INVALID` naming the segment; install still accepts any safe id), a publisher-signed manifest whose signature verifies, an entry inside `dist/`, the size caps, a key that is not the publisher's current key (the rule `extension publish` describes), an existing `<id>@<version>` (including a build-metadata twin such as `1.0.0+r2`), and a service-id collision with another indexed id each refuse with an `ERR_REGISTRY_*` code (exit 2). It then copies the files in and re-signs with `sequence + 1`. If `<dir>/nimbus-registry.json` exists it is read as the registry's own rules (`{"format": 1, "requirePublisherNamespace": true|false}`; unknown keys refuse with `ERR_REGISTRY_CONFIG_INVALID`); with `requirePublisherNamespace` an id must be `<publisher>/<name>` and its prefix must equal `publisher.id` (`ERR_REGISTRY_NAMESPACE_REQUIRED`). Absent, no namespace is required. `--statement <file>` (repeatable) admits publisher-signed `key.rotate`/`key.revoke` statements into the index first, by the same rule `extension publish --statement` describes; any it cannot admit refuses the add. A version signed by a publisher's rotated key moves the extension's entry to that key. `--scores <scores.json>` signs a score and a baseline from the `scores.json` the registry action's `score` or `score-package` mode wrote (shapes in [registry-hosting.md](../registry-hosting.md#eval-scores)), by the same judge the sign action uses. With `score-package`, give this command the same `.tgz` that mode scored (`nimbus extension pack`): a directory packed here hashes differently, so the entry would not be used. The file is read once, before the source package is touched, and the decision is made before the first file is written, so a refusal leaves the registry folder untouched. A package with an eval suite is refused (`refusing to add <id>@<version>: <reason>`, exit 2) when the file has no entry under its `<id>@<version>`, the entry is malformed or for another package (`packageSha256` differs), its eval failed, or its score is invalid; a file that cannot be read, is over 4 MiB or is not a JSON object is refused too. A bad baseline never refuses: a malformed or unbound one is ignored with a one-line notice and the version is signed without it. A package with no suite signs only a baseline, and a starter pack signs neither. The `added` line says `, quality N/100` and `, baseline passed` or `, baseline failed` for what was signed.
- `remove <dir> <id>[@<version>] [--key <path>]` removes one version (or the whole id) from the index and re-signs. Files stay on disk. Removing an id's last version removes the id entry.
- `revoke-key <dir> <fingerprint> --publisher <id> --reason <text> [--key <path>]` and `takedown <dir> <id>[@<version>] --reason <text> [--publisher <id>] [--key <path>]` sign a block FOR THIS REGISTRY with its root key and re-sign the index: every client that installed from this registry (under this root) refuses the code it covers at install, update and spawn until its owner re-approves (I48); clients that installed the same id from elsewhere are untouched. A takedown names the publisher the index binds to the id; for an id the index no longer carries (removed after users installed it) pass `--publisher`. A block the index already carries (same key, or same id and publisher with covering versions) is a no-op. Blocks are permanent. For a GitHub registry, whose root key lives only in its CI, add `--github <clone>` instead of `<dir>`: the command writes `trust-requests/<name>.json` into the clone (and touches nothing else); commit it in a pull request, and on merge the sign workflow signs it with the root key behind the `registry-signing` approval. Anyone can propose such a pull request, as anyone can propose a publish; the check marks it `MAINTAINER REQUEST` so the reviewer knows what merging means.
- `set-liveness-key <dir> (<public key> | --generate [--liveness-key <path>] [--force]) [--key <root key>]` names the key that signs `liveness.json` in an existing registry's index and re-signs it at `sequence + 1` with the root key. Give a public key (canonical base64 of 32 bytes), or `--generate` to make a pair and write the private half to `--liveness-key` (default `~/.nimbus/registry-liveness-key`; `--force` overwrites) before anything is signed. It refuses a key equal to the root key, and a key file inside `<dir>` or equal to the root key's file. It prints the new fingerprint. It needs the registry's root key file locally: for a GitHub registry, whose root key lives only in its CI, run it in the `gh-pages` site checkout with `--key <root key file>` (as `set-report-url`) and push that branch by hand. The registry still needs the `registry-liveness.yml` workflow and the secret before anything is published (see [registry-hosting.md](../registry-hosting.md#liveness-checks)).
- `set-report-url <dir> <https url> [--key <path>]` (and `init --report-url <https url>`) sets where `nimbus extension report` sends users of this registry. A GitHub registry gets its own issue form automatically from its first sign run.

Every command checks that the folder's index is signed by the key given, and writes `index.json` through a temporary file and an atomic rename. Exit code is `2` for a refusal or usage error.

```bash
nimbus registry maintain init ./registry --key ./registry-key
nimbus registry maintain init ./extensions --github
nimbus registry maintain add ./registry ./my-extension --channel beta --key ./registry-key
nimbus registry maintain remove ./registry com.example.tool@1.0.0 --key ./registry-key
```

---

### `nimbus trust maintain …` — running the feed (Nimbus maintainers)

Offline tooling for whoever runs the Nimbus trust feed: no gateway, no network, no Vault. The feed's default branch holds its **source**, never a signed document: `publishers/<publisherId>.json` (one per verified publisher: `{ "publisherId", "keys", "github" }`), `requests/<name>.json` (a `key.revoke` or `extension.takedown` to sign with the Nimbus trust root) and `statements/<statement id>.json` (a verified publisher's own signed rotation or revocation). Every command below except `init`, `plan` and `sign` only writes those files, so it works the same on a local feed folder and on a clone of the GitHub feed repository (commit, open a pull request, merge; the `trust-sign` workflow signs).

| Command | What it does |
|---|---|
| `init <dir> [--key <path>] [--force] [--github [--action-ref <40-hex>] [--site <path>] [--default-branch <name>]]` | Generates the trust root key (default `~/.nimbus/trust-root-key`; refused inside `<dir>` or the site), writes the source skeleton and a signed empty `trust.json` at sequence 1 — beside the source for a local folder, into `--site` (default `<dir>-site`) for `--github`, which also writes `trust-check.yml`, `trust-sign.yml` (behind the `trust-signing` environment and its `NIMBUS_TRUST_ROOT_KEY` secret) and a README, and prints the owner's next steps. |
| `verify-publisher <dir> <publisherId> --key <public key file\|base64>... --github <handle>` | Writes `publishers/<id>.json` (1–10 keys). It records that you checked the publisher's GitHub identity; it does not check it. |
| `unverify-publisher <dir> <publisherId>` | Removes that file: the next feed drops the badge. It never removes a block. |
| `revoke-key <dir> <fingerprint> --publisher <id> --reason <text>` | Writes a revocation request. |
| `takedown <dir> <id>[@<version>] --publisher <id> --reason <text>` | Writes a takedown request; `--publisher` is required (the feed binds no extensions). |
| `add-statement <dir> <statement file>` | Copies a publisher-signed `key.rotate` / `key.revoke` (one that verifies against the key it concerns) to `statements/`. |
| `plan <dir>` | Prints what the next feed would change and every file that would be skipped, with its reason. |
| `sign <dir> [--key <path>]` | Local folder only: builds and signs the next `trust.json` (sequence + 1). A `--github` feed is refused — its sign workflow signs it. |

What the next feed carries (the same rule for `sign` and the `trust-sign` workflow): every block already in the feed, always — a deleted request file or an un-verified publisher removes none; each request signed once by meaning (a re-run, a renamed copy or one covered by a wider takedown adds nothing); one `publisher.verified` per publisher file, kept byte for byte while the file is unchanged; and a publisher statement only when it is signed by a key the publisher is verified with, or one reached from such a key by a rotation the feed carries — so a stranger's key cannot plant a rotation or revocation for a publisher it does not hold. A revocation of the trust root's own key is refused. Nothing new means nothing is signed.
