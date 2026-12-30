# I36 — a browser-reachable file question never reaches the federation

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement.** `agents.ghost` and `agents.conflicts` ask no paired peer about a file named by a forge coordinate (`{ service, repo, refAndPath }`). `requireFileParam` in `packages/gateway/src/ipc/agents-rpc/file-param.ts` REFUSES a request that carries `namespace`/`namespaces` alongside one, and marks the question `localOnly`, on which `spacesToAsk` returns no namespace, so neither the federated query nor `ghost`'s expertise question is sent. Both halves are needed: those two agents ask in every known namespace when none is named, and the forge shape exists for the browser client — reachable over HTTP under the `agents` token scope. Without this, any holder of that token could turn a question about one source file into outbound peer network calls, from a client whose entire premise is that it talks to `127.0.0.1` and nothing else.

**Refused, not silently emptied.** Dropping the namespaces and answering locally would tell a caller who asked for a federated answer that they had received one. The local `{ file }` shape is a terminal caller naming a path on their own disk, is unaffected, and still fans out — the bound is on the SHAPE a browser can produce, not on the agents. The brief states in its gaps that nobody was asked.

**Distinct from I17,** which governs answering an INBOUND `federation.query`. This is the outbound direction: who may cause this gateway to ask its peers anything.

**Wired at:**

- `packages/gateway/src/ipc/agents-rpc/file-param.ts` `requireFileParam` — the single guard both `handleGhost` and `handleConflicts` (in `ipc/agents-rpc/handlers-federated.ts`) call. The forge branch throws `-32602` on a namespace before `resolveFileByRemote` runs, and sets `localOnly` on what it returns.
- `packages/gateway/src/agents/_lib/fanout-deps.ts` `spacesToAsk` — the one place where the cross-colleague agents choose the namespaces to ask in. `ghost`'s expertise question goes only to the peers that shared a matching item there, so with no namespace it goes to nobody.
- Runtime test in `packages/gateway/src/security-invariants/i36-browser-file-question.test.ts` — the `I36` describe block.

**Anti-pattern:** reading `namespaces` once for both shapes and passing the value through, which is exactly how this shipped before the guard existed; asking peers anything outside the namespaces `spacesToAsk` returned, as `ghost`'s expertise question did until 2026-12-28 (it went to every paired peer whatever the shape); testing this with no paired peer, where nothing can be sent anyway; or adding a third agent that takes a forge coordinate without routing it through `requireFileParam`.

**How to comply:** a new agent that accepts a forge coordinate takes it through `requireFileParam`. If a future caller genuinely needs federated fan-out over a forge coordinate, that is a new decision with its own gate — not a relaxation of this one.
