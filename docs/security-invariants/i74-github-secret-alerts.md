# I74 — a secret GitHub found never reaches Nimbus

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:**

- **(a)** GitHub is asked to leave the value out: every request for leaked-secret alerts, for a list or for one alert, carries `hide_secret=true`, on every page and after a redirect. One file makes these requests.
- **(b)** Where an answer holds the value all the same, it is not read. An alert becomes an item field by field; the key `secret` and every key that ends in `_comment`, in which people paste secrets, are never read, and a field GitHub adds later stays out by itself. The message of a code scanning alert is not copied either, because a tool may quote code in it.
- **(c)** Nothing of an answer that is an error, no JSON or no list is logged, stored or put into an error. The caught error of a request is dropped, since its text can quote the answer.

**Why:** a leaked secret in a local index would be searchable, embedded, shown to a model and part of every backup. To act on the alert the owner needs the kind of secret, the file and the line, and opens GitHub for the rest.

**Wired at:** `packages/gateway/src/connectors/github-security/alert-request.ts` (clauses (a) and (c)), `packages/gateway/src/connectors/github-security/alert-mapping.ts` (clause (b)).

**Static rule:** **D60** (see its section below).

**Anti-patterns:**

- Asking for `secret-scanning` from another file, a tool or a script: the parameter is then one line somebody can forget.
- Copying an alert or a part of it with a spread.
- Logging the body of a refused request "to see what GitHub said".

**Enforced by:** `packages/gateway/src/security-invariants/i74-github-secret-alerts.test.ts`, with `packages/gateway/src/connectors/github-security/alert-request.test.ts` and `packages/gateway/src/connectors/github-security/alert-mapping.test.ts`.

**Stated bounds:** the fields that are kept are GitHub's own words about the alert (the type of the secret, the path of the file). A secret that somebody put into a file name, or into the title of an advisory or a rule, is stored like any other name. The `github` tools of the connector process are not part of this rule: they read what the owner or a model asks them for.

## D60 — the secret GitHub found is neither asked for nor read (tied to I74)

**Statement.** (`scripts/structure-audit/invariants/github-secret-alerts.ts`, `checkGithubSecretAlerts`; reported in `invariants/report-4.ts`.) Over non-test gateway source without the `testing/` folders, comments stripped:

- **`github-secret-asked`.** The text `secret-scanning` stands only in `connectors/github-security/alert-request.ts`.
- **`github-secret-hidden`.** That file sets `hide_secret` to `true`.
- **`github-secret-read`.** No file of the connector reads a key `secret` or one that ends in `_comment`.

**Stated bounds.** A text scan: a key put together at run time evades it. The I74 test proves the behaviour. `connectors/github-security/alert-request.ts` is a rule anchor.
