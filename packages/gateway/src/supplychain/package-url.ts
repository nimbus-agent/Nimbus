/** Reading package URLs, and which package names may be sent to a public registry (I70). */

export type RegistryEcosystem = "npm" | "pypi";

export interface PackageUrl {
  /** The type as written: `npm`, `pypi`, `golang`. */
  readonly type: string;
  /** With its namespace: `@scope/name`. */
  readonly name: string;
  readonly version: string | undefined;
  /** A `repository_url`, a checksum, a platform: anything after `?`. */
  readonly qualified: boolean;
}

const MAX_PURL = 1000;

function decoded(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/** `pkg:type/namespace/name@version?qualifiers#subpath`, or undefined when it is not one. */
export function parsePackageUrl(purl: string): PackageUrl | undefined {
  if (purl.length > MAX_PURL) return undefined;
  const match = /^pkg:([a-z][a-z0-9.+-]*)\/([^?#]+)(\?[^#]*)?(#.*)?$/i.exec(purl);
  const [, type, path, qualifiers] = match ?? [];
  if (type === undefined || path === undefined) return undefined;
  const at = path.lastIndexOf("@");
  // An `@` in front is a scope written without escaping, not a version.
  const cut = at > 0 && path[at - 1] !== "/" ? at : path.length;
  const name = decoded(path.slice(0, cut));
  const version = decoded(path.slice(cut + 1));
  if (name === undefined || name === "" || version === undefined) return undefined;
  return {
    type: type.toLowerCase(),
    name,
    version: version === "" ? undefined : version,
    qualified: qualifiers !== undefined && qualifiers !== "?",
  };
}

/** PEP 503: PyPI reads `Acme_Internal`, `acme.internal` and `acme-internal` as one name. */
export function pypiName(name: string): string {
  return name.toLowerCase().replace(/[-_.]+/g, "-");
}

const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/i;
const NPM_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PYPI_NAME = /^[A-Z0-9](?:[A-Z0-9._-]*[A-Z0-9])?$/i;
const PYPI_VERSION = /^[0-9A-Za-z][0-9A-Za-z.!_-]*$/;

const isName = (type: string, name: string): boolean =>
  name.length <= 214 && (type === "npm" ? NPM_NAME : PYPI_NAME).test(name);

/** One exact version: `^1.0.0` and `>= 2` are not. */
const isVersion = (type: string, version: string): boolean =>
  version.length <= 256 && (type === "npm" ? NPM_VERSION : PYPI_VERSION).test(version);

/** `purl` with `version` put in where it has none: GitHub leaves it out of some it removes. */
export function withVersion(purl: string, version: string | null): string {
  const parsed = parsePackageUrl(purl);
  if (parsed === undefined || version === null || parsed.version !== undefined) return purl;
  const known = parsed.type === "npm" || parsed.type === "pypi";
  if (!known || parsed.qualified || !isVersion(parsed.type, version)) return purl;
  return `${purl}@${encodeURIComponent(version)}`;
}

/** Whether `name` fits `pattern`, where `*` stands for any run of characters. Linear: no regex. */
export function matchesPattern(pattern: string, name: string): boolean {
  const [first = "", ...rest] = pattern.split("*");
  if (rest.length === 0) return name === pattern;
  const last = rest.pop() ?? "";
  if (!name.startsWith(first)) return false;
  let at = first.length;
  for (const part of rest) {
    const found = name.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return name.length - last.length >= at && name.endsWith(last);
}

function isPrivate(type: RegistryEcosystem, name: string, patterns: readonly string[]): boolean {
  const normal = type === "npm" ? (v: string) => v.toLowerCase() : pypiName;
  const key = normal(name);
  return patterns.some((p) => matchesPattern(normal(p), key));
}

export type RegistryQuestion =
  /** Safe to ask: the registry, and the name and version in its own spelling. */
  | {
      readonly kind: "ask";
      readonly type: RegistryEcosystem;
      readonly name: string;
      readonly version: string;
    }
  /** Another ecosystem, or no exact version: nothing to ask. */
  | { readonly kind: "not_covered" }
  /** Not sent: it may be the owner's private package. */
  | { readonly kind: "withheld" };

/**
 * Whether a registry may be asked about `purl`. A name is withheld when the owner listed it, when
 * its npm scope is the owner of a listed repository, when the package URL says anything beyond name
 * and version (a `repository_url` means another registry), and when it does not fit the registry's
 * own grammar.
 */
export function registryQuestion(
  purl: string,
  known: { readonly privatePackages: readonly string[]; readonly repos: readonly string[] },
): RegistryQuestion {
  const parsed = parsePackageUrl(purl);
  const type = parsed?.type;
  if (parsed === undefined || (type !== "npm" && type !== "pypi")) return { kind: "not_covered" };
  const { name, version, qualified } = parsed;
  if (qualified || !isName(type, name) || isPrivate(type, name, known.privatePackages)) {
    return { kind: "withheld" };
  }
  const scope = /^@([^/]+)\//.exec(name)?.[1]?.toLowerCase();
  const owners = known.repos.map((r) => r.slice(0, r.indexOf("/")).toLowerCase());
  if (scope !== undefined && owners.includes(scope)) return { kind: "withheld" };
  if (version === undefined || !isVersion(type, version)) return { kind: "not_covered" };
  return { kind: "ask", type, name: type === "pypi" ? pypiName(name) : name, version };
}
