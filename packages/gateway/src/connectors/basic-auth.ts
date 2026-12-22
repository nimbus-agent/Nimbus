// The HTTP Basic `Authorization` header value, built once for every connector that signs in with one.

export function basicAuthHeader(user: string, password: string): string {
  const b64 = Buffer.from(`${user}:${password}`, "utf8").toString("base64");
  return `Basic ${b64}`;
}
