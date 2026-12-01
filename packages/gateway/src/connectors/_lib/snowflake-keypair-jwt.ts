// Phase 8 S4b (owner ruling 2026-12-01: key-pair signing): a fresh RS256 JWT for the Snowflake SQL API, minted per
// run from the user's RSA private key, and the account's HTTPS host. Following
// https://docs.snowflake.com/en/developer-guide/sql-api/authenticating:
//   sub = <ACCOUNT>.<USER>, iss = sub + ".SHA256:" + base64(SHA-256(SPKI DER of the public key)), both uppercase;
//   valid at most one hour (59 minutes here); RS256.
// The key never leaves this function: it is parsed, used to sign, and dropped. Errors never carry key material.
import { createHash, createPrivateKey, createPublicKey, type KeyObject, sign } from "node:crypto";

export class SnowflakeKeyError extends Error {}

/** A cloud region segment (`us-east-2`, `eu-west-1`): the second part of an account-locator name. */
const REGION_RE = /^[a-z]+(?:-[a-z]+)*-\d+$/;
/** The account names accepted at all: letters, digits, `.`, `_` and `-`, no leading or trailing punctuation. */
const ACCOUNT_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,126}[A-Za-z0-9])?$/;
const JWT_LIFETIME_S = 59 * 60;

type AccountForm = "plain" | "locator" | "org-dot" | "global";

/** Which documented form an account name is in (case-insensitive). */
function accountForm(lower: string): AccountForm {
  if (lower.endsWith(".global")) return "global";
  const parts = lower.split(".");
  if (parts.length === 1) return "plain";
  const second = parts[1] ?? "";
  if (parts.length >= 3 || second === "privatelink" || REGION_RE.test(second)) return "locator";
  return "org-dot";
}

/** The account identifier the JWT claims carry (uppercase; never `-GLOBAL`, never a region). */
export function snowflakeJwtAccount(account: string): string {
  const lower = account.trim().toLowerCase();
  const form = accountForm(lower);
  let id = lower;
  if (form === "global") {
    const base = lower.slice(0, -".global".length);
    const dash = base.indexOf("-");
    id = dash === -1 ? base : base.slice(0, dash);
  } else if (form === "locator") {
    id = lower.slice(0, lower.indexOf("."));
  } else if (form === "org-dot") {
    id = lower.replace(".", "-");
  }
  return id.toUpperCase();
}

/**
 * `https://<host>.snowflakecomputing.com` for a stored account, or null when the name could steer the request
 * anywhere else (the JWT is in its header). An `<org>.<account>` name uses a hyphen in the host (the dot form is for
 * SQL identifiers only); a locator keeps its dots; `_` becomes `-`.
 */
export function snowflakeHost(account: string): string | null {
  if (!ACCOUNT_RE.test(account) || account.includes("..")) return null;
  const lower = account.toLowerCase();
  const label = (accountForm(lower) === "org-dot" ? lower.replace(".", "-") : lower).replaceAll(
    "_",
    "-",
  );
  let url: URL;
  try {
    url = new URL(`https://${label}.snowflakecomputing.com`);
  } catch {
    return null;
  }
  const ok =
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    url.hostname === `${label}.snowflakecomputing.com` &&
    url.hostname.endsWith(".snowflakecomputing.com");
  return ok ? `https://${url.hostname}` : null;
}

function rsaKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    // An encrypted key asks for a passphrase here; a non-PEM fails to parse. Neither message is passed on.
    throw new SnowflakeKeyError(
      "the Snowflake private key must be an unencrypted RSA key in PEM (PKCS#8 or PKCS#1)",
    );
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new SnowflakeKeyError("the Snowflake private key must be an RSA key");
  }
  return key;
}

const b64url = (v: string | Buffer): string => Buffer.from(v).toString("base64url");

export function mintSnowflakeJwt(o: {
  readonly account: string;
  readonly user: string;
  readonly privateKeyPem: string;
  readonly nowMs: number;
}): string {
  const key = rsaKey(o.privateKeyPem);
  const spki = createPublicKey(key).export({ type: "spki", format: "der" });
  const fingerprint = createHash("sha256").update(spki).digest("base64");
  const sub = `${snowflakeJwtAccount(o.account)}.${o.user.trim().toUpperCase()}`;
  const iat = Math.floor(o.nowMs / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = b64url(
    JSON.stringify({ iss: `${sub}.SHA256:${fingerprint}`, sub, iat, exp: iat + JWT_LIFETIME_S }),
  );
  const signature = sign("RSA-SHA256", Buffer.from(`${head}.${body}`), key).toString("base64url");
  return `${head}.${body}.${signature}`;
}
