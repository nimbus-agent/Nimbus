// A Backstage entity ref as `nimbus.toml`'s `catalog_ref` writes it (Phase 8 S1c): `[kind:][namespace/]name`,
// the kind defaulting to `component` and the namespace to `default`, compared lower-cased (Backstage
// compares refs case-insensitively). Owner refs keep their own default kind (`group`), so this is a
// separate parser from the service view's owner comparison. Pure.

const PART = /^[A-Za-z0-9_.-]{1,128}$/;

/** `kind:namespace/name`, lower-cased, or null when `raw` is not a ref. */
export function normalizeCatalogRef(raw: string): string | null {
  const s = raw.trim();
  const colon = s.indexOf(":");
  const kind = colon < 0 ? "component" : s.slice(0, colon);
  const rest = colon < 0 ? s : s.slice(colon + 1);
  const slash = rest.indexOf("/");
  const namespace = slash < 0 ? "default" : rest.slice(0, slash);
  const name = slash < 0 ? rest : rest.slice(slash + 1);
  if (![kind, namespace, name].every((p) => PART.test(p))) return null;
  return `${kind}:${namespace}/${name}`.toLowerCase();
}
