/** The document's security schemes, and the credential names and env vars the used ones get. */

import { isRecord } from "../../../lib/json-object.ts";
import { credentialEnv, credentialName, fitCredentialNames } from "../names.ts";
import { emptyObject, type Obj, own } from "../refs.ts";
import type { Candidate } from "./candidates.ts";
import { type Context, resolveIn, warn } from "./context.ts";
import { credentialHeaderRefused } from "./headers.ts";
import type { CredentialUse } from "./types.ts";

// ---------------------------------------------------------------------------------------------
// Security schemes and credentials
// ---------------------------------------------------------------------------------------------

export interface SchemeTable {
  /** Every supported declared scheme, in declaration order. */
  readonly supported: Map<string, SupportedScheme>;
  readonly unsupported: string[];
}

export type SupportedScheme =
  | { readonly kind: "header" | "query"; readonly name: string }
  | { readonly kind: "bearer" }
  | { readonly kind: "basic" };

function classifyApiKey(scheme: Obj): SupportedScheme | string {
  const where = own(scheme, "in");
  const name = own(scheme, "name");
  if ((where === "header" || where === "query") && typeof name === "string" && name !== "") {
    // A header key may be Authorization (common), but never Host or another transport header.
    if (where === "header" && credentialHeaderRefused(name)) {
      return "apiKey in a header the extension may not set";
    }
    return { kind: where, name };
  }
  return `apiKey in ${typeof where === "string" ? where : "an unknown location"}`;
}

function classifyHttp(scheme: Obj): SupportedScheme | string {
  const raw = own(scheme, "scheme");
  const value = typeof raw === "string" ? raw.toLowerCase() : "";
  if (value === "bearer") return { kind: "bearer" };
  if (value === "basic") return { kind: "basic" };
  return `http ${value === "" ? "with no scheme" : value}`;
}

/** The supported shape of a scheme, or a short description of why it is not supported. */
function classifyScheme(scheme: unknown): SupportedScheme | string {
  if (!isRecord(scheme)) return "not an object";
  const type = own(scheme, "type");
  if (type === "apiKey") return classifyApiKey(scheme);
  if (type === "http") return classifyHttp(scheme);
  return typeof type === "string" ? type : "no type";
}

export function buildSchemeTable(ctx: Context): SchemeTable {
  const table: SchemeTable = { supported: new Map(), unsupported: [] };
  const schemes = own(own(ctx.doc, "components"), "securitySchemes");
  if (!isRecord(schemes)) return table;
  for (const schemeName of Object.keys(schemes)) {
    const scheme = resolveIn(ctx, schemes[schemeName], `security scheme ${schemeName}`);
    const supported = classifyScheme(scheme);
    if (typeof supported === "string") {
      table.unsupported.push(`${schemeName} (${supported})`);
    } else {
      table.supported.set(schemeName, supported);
    }
  }
  return table;
}

/**
 * The scheme the operation uses: the first alternative of its own `security` (else the
 * document's) that names exactly one supported scheme. `null` when there is none; a list whose
 * alternatives are all unsupported (and none is the anonymous `{}`) is warned about.
 */
export function pickScheme(c: Candidate, ctx: Context, schemes: SchemeTable): string | null {
  const security = Object.hasOwn(c.op, "security") ? c.op["security"] : own(ctx.doc, "security");
  if (!Array.isArray(security)) return null;
  let anonymous = false;
  for (const alternative of security) {
    if (!isRecord(alternative)) continue;
    const keys = Object.keys(alternative);
    if (keys.length === 0) anonymous = true;
    const only = keys.length === 1 ? (keys[0] as string) : undefined;
    if (only !== undefined && schemes.supported.has(only)) return only;
  }
  if (security.length > 0 && !anonymous) {
    warn(ctx, `${c.label}: no supported security alternative; generated without a credential`);
  }
  return null;
}

function credentialUse(supported: SupportedScheme, envs: readonly string[]): CredentialUse {
  const env = envs[0] as string;
  if (supported.kind === "basic") return { kind: "basic", env, passwordEnv: envs[1] as string };
  if (supported.kind === "bearer") return { kind: "bearer", env };
  return { kind: supported.kind, name: supported.name, env };
}

interface AssignedCredentials {
  readonly uses: ReadonlyMap<string, CredentialUse>;
  readonly credentials: Record<string, { env: string }>;
}

/**
 * Names and env vars for the schemes some generated operation USES, in declaration order, so an
 * unused scheme never claims a name.
 */
export function assignCredentials(
  schemes: SchemeTable,
  used: ReadonlySet<string>,
): AssignedCredentials {
  const uses = new Map<string, CredentialUse>();
  const credentials = emptyObject() as Record<string, { env: string }>;
  const takenNames = new Set<string>();
  const takenEnvs = new Set<string>();
  for (const [schemeName, supported] of schemes.supported) {
    if (!used.has(schemeName)) continue;
    const suffixes = supported.kind === "basic" ? ["_user", "_password"] : [""];
    const names = fitCredentialNames(credentialName(schemeName), suffixes, takenNames, takenEnvs);
    const envs = names.map(credentialEnv);
    names.forEach((n, i) => {
      const env = envs[i] as string;
      takenNames.add(n);
      takenEnvs.add(env);
      credentials[n] = { env };
    });
    uses.set(schemeName, credentialUse(supported, envs));
  }
  return { uses, credentials };
}
