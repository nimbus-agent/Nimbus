# I34 — locality is declared once per adapter, and a cloud adapter can never claim to be local

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement.** Every `LlmProvider` declares `isLocal` from exactly one source: a local runtime derives it from its resolved base URL via `llm/base-url-locality.ts` `isLoopbackBaseUrl`; a cloud adapter hardcodes `false`. No code re-derives locality from a vendor id.

**Why it is numbered.** `isLocal` is the single field read by two independent defenses: air-gap refusal (`LlmRouter.firstAvailableRoute` skips every non-local route under `[llm] enforce_air_gap`) and the I29 `model`-class appender (`egress/model-egress.ts` `wrapLedgeredProvider` wraps only a non-local provider). A wrong `true` is one word and fails silently in both directions at once — the prompt leaves the machine under a setting that promised it would not, and no ledger row records that it did. Neither defense can detect the other's failure, because both read the same field.

**Anti-patterns.**

- A hardcoded `isLocal = true` on a runtime whose base URL is user-configurable. This SHIPPED: `OllamaProvider` and `LlamaCppProvider` both declared `true` while `[llm.local.*]` accepted a LAN host, so `base_url = "http://192.168.1.50:8080"` survived `enforce_air_gap` and appended no ledger row. Fixed in slice 1 (PR #1352).
- Deriving a cloud adapter's locality from its base URL. The inverse mistake: pointing the Anthropic adapter at `http://127.0.0.1:4000` (a LiteLLM-style proxy) does not make the traffic local — the proxy forwards to Anthropic. Cloud adapters hardcode `false`.
- A second locality lookup keyed on `providerId`. Three copies of this fact existed before slice 1 (`llm/router.ts`, `ipc/llm-rpc.ts`, `llm/registry.ts`) and had to agree; `LOCAL_PROVIDER_IDS` and its duplicates were deleted there and must not come back.

**Wiring.** `packages/gateway/src/llm/base-url-locality.ts` (the one definition), read off the provider instance everywhere else — never recomputed at a consuming site.

**Enforcement test.** `packages/gateway/src/security-invariants/i34-locality.test.ts`, `describe("I34 — locality is declared once…")`: a LAN-pointed local runtime reports `isLocal === false`, a loopback one reports `true`, no file reintroduces a vendor-id locality table, and `isLoopbackBaseUrl` has exactly one definition site. Complemented by `packages/gateway/src/llm/local-definition.test.ts`, which scans the four files that historically held duplicate literal pairs.

**No static `D` rule.** I34 ships none: the property is about the VALUE a constructor computes, which a regex over source text cannot check. The structural half — that no second definition site exists — is carried by the two source scans named above instead.
