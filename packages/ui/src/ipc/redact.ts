/** Redaction of secrets from IPC error text before it reaches the UI (moved out of `client.ts`). */

const FORBIDDEN_VALUE_KEYS: readonly string[] = [
  "passphrase",
  "recoverySeed",
  "mnemonic",
  "privateKey",
  "encryptedVaultManifest",
  "pat",
];

const SENSITIVE_KEY_PATTERN = /(token|key|secret|password|credential|bearer|auth)/i;

export function isSensitiveKeyName(name: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(name);
}

export function redactSensitiveSubstrings(input: string): string {
  let out = input;
  for (const key of FORBIDDEN_VALUE_KEYS) {
    const assignRe = new RegExp(String.raw`${key}\s*[=:]\s*"?([^\s",}]+)"?`, "gi");
    out = out.replace(assignRe, `${key}=[REDACTED]`);
    const jsonRe = new RegExp(String.raw`"${key}"\s*:\s*"[^"]*"`, "gi");
    out = out.replace(jsonRe, `"${key}":"[REDACTED]"`);
  }
  out = out.replaceAll(
    /"(\w*(?:token|key|secret|password|credential|bearer|auth)\w*)"\s*:\s*"[^"]*"/gi,
    (_match, k: string) => `"${k}":"[REDACTED]"`,
  );
  out = out.replaceAll(
    /(\b\w*(?:token|key|secret|password|credential|bearer|auth)\w*)\s*[=:]\s*"?([^\s",}]+)"?/gi,
    (_match, k: string) => `${k}=[REDACTED]`,
  );
  return out;
}
