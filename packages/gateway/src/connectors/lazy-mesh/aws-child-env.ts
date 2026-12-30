// What a child that is given one AWS credential needs (invariants I68 and I29): the check of a credential's parts, and the
// variables. It reads no secret and starts nothing.

/** Printable ASCII, no space: what a credential may hold, and nothing that could end a variable early. */
export const isVisible = (v: unknown): v is string =>
  typeof v === "string" && /^[\x21-\x7e]+$/.test(v);

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/** The time of an `Expiration` in milliseconds; `undefined` for anything but a full ISO time with its zone. */
export function parseExpiration(v: unknown): number | undefined {
  if (typeof v !== "string" || !ISO_TIME.test(v)) return undefined;
  const at = Date.parse(v);
  return Number.isFinite(at) ? at : undefined;
}

export interface AwsKey {
  readonly id: string;
  readonly secret: string;
  readonly token?: string | undefined;
}

/** `region` may be empty: the child is then told none. */
export function childAwsEnv(
  platform: NodeJS.Platform,
  region: string,
  key: AwsKey,
): Record<string, string> {
  const nowhere = platform === "win32" ? "NUL" : "/dev/null";
  return {
    AWS_ACCESS_KEY_ID: key.id,
    AWS_SECRET_ACCESS_KEY: key.secret,
    ...(key.token === undefined ? {} : { AWS_SESSION_TOKEN: key.token }),
    ...(region === "" ? {} : { AWS_REGION: region, AWS_DEFAULT_REGION: region }),
    // An SDK in the child does not go looking for another credential.
    AWS_CONFIG_FILE: nowhere,
    AWS_SHARED_CREDENTIALS_FILE: nowhere,
    AWS_EC2_METADATA_DISABLED: "true",
  };
}
