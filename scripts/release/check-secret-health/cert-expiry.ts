/** How close a signing certificate or key is to expiry. */

export type CertStatus = "ok" | "expiring" | "expired" | "indeterminate" | "not-configured";

/** Guard against malformed/localized binary output — an unparseable date must be indeterminate, never a false "ok" (plan-review #2). */
export function safeParseDate(dateStr: string): Date | null {
  const d = new Date(dateStr.trim());
  return Number.isNaN(d.getTime()) ? null : d;
}

export function evaluateCertExpiry(
  notAfter: Date | null,
  now: Date,
  thresholdDays: number,
): CertStatus {
  if (notAfter === null || Number.isNaN(notAfter.getTime())) return "indeterminate";
  const days = (notAfter.getTime() - now.getTime()) / 86_400_000;
  if (days < 0) return "expired";
  if (days <= thresholdDays) return "expiring";
  return "ok";
}

// --- I/O orchestration (injected cert decoders so tests never spawn gpg/openssl) ---
export type CertDecoder = (secretEnvVar: string, passwordEnvVar: string) => Promise<Date | null>;
