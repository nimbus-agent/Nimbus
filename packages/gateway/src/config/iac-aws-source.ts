import { readFileSync } from "node:fs";
import { getLayeredConfig } from "./layered-config.ts";
import { isTableHeader, parseString, splitKeyValue, stripComment } from "./toml-primitives.ts";

/**
 * Where infrastructure runs get a temporary AWS credential (Phase 12 Wave 5, invariant I68): `[iac] aws_role_arn` (AWS
 * STS), or `aws_vault_path` with `vault_addr` (HashiCorp Vault). `invalid` is a state of its own, never `off`: an owner
 * who asked for temporary credentials must not silently get the permanent one, so whoever reads it refuses.
 */
export type IacAwsSource =
  | { readonly kind: "off" }
  | { readonly kind: "role"; readonly arn: string }
  | IacVaultSource
  | { readonly kind: "invalid" };

export interface IacVaultSource {
  readonly kind: "vault";
  /** `<mount>/creds/<role>` or `<mount>/sts/<role>`. */
  readonly path: string;
  /** An origin: scheme, host and port, nothing after them. */
  readonly addr: string;
  readonly namespace?: string;
}

const OFF: IacAwsSource = Object.freeze({ kind: "off" });
const INVALID: IacAwsSource = Object.freeze({ kind: "invalid" });
const KEYS = ["aws_role_arn", "aws_vault_path", "vault_addr", "vault_namespace"] as const;
const MENTIONS_KEY = /\b(?:aws_role_arn|aws_vault_path|vault_addr|vault_namespace)\b/;
/** IAM's own rules: a path of printable ASCII, 512 characters with both slashes, and a name of up to 64. */
const ROLE_ARN =
  /^arn:(?:aws|aws-cn|aws-us-gov):iam::\d{12}:role\/(?:[\x21-\x7e]{1,510}\/)?[\w+=,.@-]{1,64}$/;
const UNICODE_ESCAPE = /\\(?:u([\dA-Fa-f]{4})|U([\dA-Fa-f]{8})|x([\dA-Fa-f]{2}))/g;

/** The line as TOML reads it: a quoted key may spell any letter as an escape. */
function unescaped(text: string): string {
  return text.replace(UNICODE_ESCAPE, (all, a?: string, b?: string, c?: string) => {
    const code = Number.parseInt(a ?? b ?? c ?? "", 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  });
}
/** Segments that start with a letter, digit or underscore: no `..`, no empty one, nothing a command reads as a flag. */
const SEGMENTS = /^\w[\w.-]*(?:\/\w[\w.-]*)*$/;
const AWS_ENGINE_PATH = /\/(?:creds|sts)\/[^/]+$/;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);

function isSegments(value: string): boolean {
  return value.length <= 256 && SEGMENTS.test(value);
}

/** The origin of a HashiCorp Vault address, or `undefined` when it is anything but a bare, encrypted (or loopback) one. */
function vaultOrigin(value: string): string | undefined {
  if (value.length > 256 || !/^https?:\/\/[\w.:[\]-]+\/?$/.test(value)) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  return url.protocol === "https:" || LOOPBACK.has(url.hostname) ? url.origin : undefined;
}

function sourceOf(values: ReadonlyMap<string, string>): IacAwsSource {
  if (values.size === 0) return OFF;
  const arn = values.get("aws_role_arn");
  if (arn !== undefined) {
    const ok = values.size === 1 && ROLE_ARN.test(arn);
    return ok ? Object.freeze({ kind: "role", arn }) : INVALID;
  }
  const path = values.get("aws_vault_path") ?? "";
  const addr = vaultOrigin(values.get("vault_addr") ?? "");
  const namespace = values.get("vault_namespace");
  if (addr === undefined || !isSegments(path) || !AWS_ENGINE_PATH.test(path)) return INVALID;
  if (namespace === undefined) return Object.freeze({ kind: "vault", path, addr });
  return isSegments(namespace) ? Object.freeze({ kind: "vault", path, addr, namespace }) : INVALID;
}

/**
 * One file's setting. A key anywhere but in one well-formed entry of an exact `[iac]` table (the dotted form, an
 * inline table, an escaped letter, a header this line parser does not know, a repeat) is `invalid`, so no spelling is read as "not set".
 */
export function parseIacAwsSource(source: string): IacAwsSource {
  const values = new Map<string, string>();
  let inIac = false;
  for (const line of source.split(/\r?\n/)) {
    const text = stripComment(line).trim();
    if (isTableHeader(text)) inIac = text === "[iac]";
    if (!MENTIONS_KEY.test(unescaped(text))) continue;
    const kv = splitKeyValue(text);
    const key = KEYS.find((k) => k === kv?.key);
    const value = kv === undefined || !inIac ? undefined : parseString(kv.valRaw);
    if (key === undefined || typeof value !== "string" || values.has(key)) return INVALID;
    values.set(key, value);
  }
  return sourceOf(values);
}

/** The file's text, `null` when there is no file, `undefined` when it exists and cannot be read. */
function readLayerText(path: string): string | null | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    return (e as { code?: unknown }).code === "ENOENT" ? null : undefined;
  }
}

/**
 * The setting over the owner's own files, base then active profile. The last file that names any of the keys gives the
 * whole setting (nothing is combined across files); an invalid file anywhere is invalid. Read from the files, not the
 * merged text, which would hide a spelling the merge drops. A role pack cannot set the keys: they are not in
 * `pack-settable.ts`. Called once, at boot.
 */
export function loadIacAwsSourceFromConfigDir(configDir: string): IacAwsSource {
  let result: IacAwsSource = OFF;
  for (const { layer } of getLayeredConfig(configDir).snapshot().layers) {
    if (layer.kind === "pack") continue;
    const text = readLayerText(layer.path);
    if (text === undefined) return INVALID;
    if (text === null) continue;
    const here = parseIacAwsSource(text);
    if (here.kind === "invalid") return INVALID;
    if (here.kind !== "off") result = here;
  }
  return result;
}
