/**
 * The ONLY stderr shapes that count as a legitimate refusal when the boot smoke starts a connector
 * with no credentials: the connector's own report that a variable it needs was not supplied.
 *
 *  - `<VAR> is not set`, from `requireProcessEnv`;
 *  - `<VAR>, <VAR> and <VAR> are not set`, from `requireAllProcessEnv` (connectors 0.37.2), which
 *    names every missing variable of a connector in one line.
 *
 * Accepting "non-zero exit with any stderr" instead would be a hole straight through the gate: a
 * connector that crashes during import or startup also exits non-zero and writes to stderr, so the
 * smoke would report success while compiled-binary connector boot is broken. The name before the
 * verb must therefore look like an environment variable.
 */
const CREDENTIAL_REFUSAL_RE = /\b[A-Z][A-Z0-9_]* (?:is|are) not set\b/;

/** Whether `stderr` is a connector saying a variable it needs is not set. */
export function isCredentialRefusal(stderr: string): boolean {
  return CREDENTIAL_REFUSAL_RE.test(stderr);
}
