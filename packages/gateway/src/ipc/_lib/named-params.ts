/** Parameter readers for the read methods that take an optional object of named filters. */

/** The longest text filter a caller may send. */
const MAX_TEXT = 256;

/**
 * The two readers, refusing with the calling module's own error (`refuse` builds it). An absent payload
 * is an empty one; a key outside `allowed` is refused, so a misspelt filter cannot be silently ignored.
 */
export function namedParamReaders(refuse: (message: string) => Error) {
  function objectParams(
    method: string,
    params: unknown,
    allowed: readonly string[],
  ): Record<string, unknown> {
    if (params === undefined) return {};
    if (params === null || typeof params !== "object" || Array.isArray(params)) {
      throw refuse(`${method} requires an object payload`);
    }
    const p = params as Record<string, unknown>;
    for (const key of Object.keys(p)) {
      if (!allowed.includes(key)) throw refuse(`${method}: unknown parameter "${key}"`);
    }
    return p;
  }

  /** A non-empty string filter, trimmed; `undefined` when absent. */
  function optText(method: string, p: Record<string, unknown>, name: string): string | undefined {
    const raw = p[name];
    if (raw === undefined) return undefined;
    if (typeof raw !== "string" || raw.trim() === "" || raw.length > MAX_TEXT) {
      throw refuse(
        `${method}: ${name} must be a non-empty string up to ${String(MAX_TEXT)} characters`,
      );
    }
    return raw.trim();
  }

  return { objectParams, optText };
}
