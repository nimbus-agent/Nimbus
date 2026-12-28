/** The `--service <id>` value of a brief command, trimmed; refused when missing or blank. */
export function parseServiceFlag(raw: string | undefined): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new Error("--service requires a non-empty value");
  }
  return raw.trim();
}
