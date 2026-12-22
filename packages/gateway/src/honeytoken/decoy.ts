/**
 * What a decoy looks like (Phase 12 Wave 4, honeytokens). Each value has the real credential's shape, so a thief
 * takes it for one; the variable names end in `_BACKUP`, so no dotenv-style tool loads it as the real one.
 */

export type HoneytokenKind = "github" | "aws";
export type HoneytokenPart = "github_token" | "aws_key_id" | "aws_secret";

export interface DecoyValue {
  readonly part: HoneytokenPart;
  readonly name: string;
  readonly value: string;
}

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** Base64 without `=`: the matcher takes `=` as the edge between a name and its value. */
const SECRET = `${ALNUM}+/`;

export const HONEYTOKEN_NAMES: Readonly<Record<HoneytokenPart, string>> = Object.freeze({
  github_token: "GITHUB_TOKEN_BACKUP",
  aws_key_id: "AWS_ACCESS_KEY_ID_BACKUP",
  aws_secret: "AWS_SECRET_ACCESS_KEY_BACKUP",
});

function randomText(alphabet: string, length: number): string {
  // Bytes at or over the largest multiple of the alphabet's size are dropped, so every character is as likely.
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
      if (byte < limit && out.length < length) out += alphabet[byte % alphabet.length];
    }
  }
  return out;
}

/** 40 characters that are not all hexadecimal: the matcher skips all-hex runs, which are git commit ids. */
function awsSecret(): string {
  let value = randomText(SECRET, 40);
  while (/^[0-9a-f]{40}$/i.test(value)) value = randomText(SECRET, 40);
  return value;
}

export function newDecoy(kind: HoneytokenKind): readonly DecoyValue[] {
  const named = (part: HoneytokenPart, value: string): DecoyValue => ({
    part,
    name: HONEYTOKEN_NAMES[part],
    value,
  });
  return kind === "github"
    ? [named("github_token", `ghp_${randomText(ALNUM, 36)}`)]
    : [named("aws_key_id", `AKIA${randomText(BASE32, 16)}`), named("aws_secret", awsSecret())];
}
