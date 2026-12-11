/**
 * An owner in one comparable form: a CODEOWNERS `@handle` (or e-mail) as written; a Backstage entity
 * ref `[kind:][namespace/]name` expanded with Backstage's defaults for an owner (`group`, `default`),
 * so `payments-team`, `group:payments-team` and `group:default/payments-team` are one owner and
 * `user:default/payments-team` another. Lower-cased.
 */
export function canonicalOwner(owner: string): string {
  const o = owner.trim().toLowerCase();
  if (o.startsWith("@") || o.includes("@")) return o;
  const colon = o.indexOf(":");
  const kind = colon < 0 ? "group" : o.slice(0, colon);
  const rest = colon < 0 ? o : o.slice(colon + 1);
  const slash = rest.indexOf("/");
  const namespace = slash < 0 ? "default" : rest.slice(0, slash);
  const name = slash < 0 ? rest : rest.slice(slash + 1);
  return `${kind}:${namespace}/${name}`;
}
