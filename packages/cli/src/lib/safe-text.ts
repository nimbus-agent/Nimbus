/** Third-party text on one line: control, format (bidi, zero-width) and line or paragraph separator characters become a space. */
export function safeText(s: string): string {
  return s.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
}
