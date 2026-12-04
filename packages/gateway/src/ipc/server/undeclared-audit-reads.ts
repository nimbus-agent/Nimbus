/**
 * I63, step 1 of the two-step gate on the payload-bearing `audit.*` reads (`audit.list`, `audit.export`,
 * `audit.exportAll`, `audit.toolCalls`): an undeclared (`unknown`) connection is still served, and the
 * gateway logs one deprecation warning per connection per method. Step 2 refuses those connections and
 * deletes this module; it waits for the `@nimbus-dev/client` release that adds `session.declareKind` and a
 * nimbus-vscode release that declares `editor`.
 *
 * The line is a fixed string naming the method: no client id, no params, no row.
 */
export function UNDECLARED_AUDIT_READ_WARNING(method: string): string {
  return `${method}: read on a connection that declared no kind; undeclared reads of ${method} will be refused in a future release (declare the connection's kind with session.declareKind)`;
}

export type UndeclaredAuditReads = {
  /** Warn the first time this connection reads `method` undeclared; later reads are silent. */
  note(clientId: string, method: string): void;
  /** Drop a connection's state, on disconnect, so it is bounded by the live connections. */
  forget(clientId: string): void;
};

export function createUndeclaredAuditReads(
  warn: (method: string, line: string) => void,
): UndeclaredAuditReads {
  const seen = new Map<string, Set<string>>();
  return {
    note(clientId: string, method: string): void {
      let methods = seen.get(clientId);
      if (methods === undefined) {
        methods = new Set();
        seen.set(clientId, methods);
      }
      if (methods.has(method)) return;
      methods.add(method);
      warn(method, UNDECLARED_AUDIT_READ_WARNING(method));
    },
    forget(clientId: string): void {
      seen.delete(clientId);
    },
  };
}
