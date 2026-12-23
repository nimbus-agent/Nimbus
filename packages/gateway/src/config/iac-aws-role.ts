import { readFileSync } from "node:fs";
import { getLayeredConfig } from "./layered-config.ts";
import { isTableHeader, parseString, splitKeyValue, stripComment } from "./toml-primitives.ts";

/**
 * `[iac] aws_role_arn` (Phase 12 Wave 5, invariant I68): the role infrastructure runs assume, so their child gets a
 * temporary credential in place of the stored key. `invalid` is a state of its own, never `off`: an owner who asked
 * for temporary credentials must not silently get the permanent one, so whoever reads it refuses.
 */
export type IacAwsRole =
  | { readonly kind: "off" }
  | { readonly kind: "role"; readonly arn: string }
  | { readonly kind: "invalid" };

const OFF: IacAwsRole = Object.freeze({ kind: "off" });
const INVALID: IacAwsRole = Object.freeze({ kind: "invalid" });
const KEY = "aws_role_arn";
const MENTIONS_KEY = /\baws_role_arn\b/;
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

export function isIamRoleArn(value: string): boolean {
  return ROLE_ARN.test(value);
}

/**
 * One file's setting. The key anywhere but in one well-formed entry of an exact `[iac]` table (the dotted form, an
 * inline table, an escaped letter, a header this line parser does not know, a repeat) is `invalid`, so no spelling is read as "not set".
 */
export function parseIacAwsRole(source: string): IacAwsRole {
  let found: IacAwsRole = OFF;
  let inIac = false;
  for (const line of source.split(/\r?\n/)) {
    const text = stripComment(line).trim();
    if (isTableHeader(text)) inIac = text === "[iac]";
    if (!MENTIONS_KEY.test(unescaped(text))) continue;
    const kv = splitKeyValue(text);
    const arn = inIac && kv?.key === KEY ? parseString(kv.valRaw) : undefined;
    if (found.kind !== "off" || typeof arn !== "string" || !isIamRoleArn(arn)) return INVALID;
    found = Object.freeze({ kind: "role", arn });
  }
  return found;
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
 * The setting over the owner's own files, base then active profile (the later one wins; an invalid one anywhere is
 * invalid). Read from the files, not the merged text, which would hide a spelling the merge drops. A role pack cannot
 * set the key: it is not in `pack-settable.ts`. Called once, at boot.
 */
export function loadIacAwsRoleFromConfigDir(configDir: string): IacAwsRole {
  let result: IacAwsRole = OFF;
  for (const { layer } of getLayeredConfig(configDir).snapshot().layers) {
    if (layer.kind === "pack") continue;
    const text = readLayerText(layer.path);
    if (text === undefined) return INVALID;
    if (text === null) continue;
    const here = parseIacAwsRole(text);
    if (here.kind === "invalid") return INVALID;
    if (here.kind === "role") result = here;
  }
  return result;
}
