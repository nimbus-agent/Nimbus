// Phase 8 S5c: Infracost's `breakdown --format json` output (the v0.10 CLI's schema "0.2") to the
// approval's `Cost (Infracost)` text. Pure. A value Infracost did not report is a reason, never a
// guessed number; nothing from the child reaches the reason except a sanitized version string.

export type InfracostResult =
  | { readonly kind: "estimate"; readonly text: string }
  | { readonly kind: "unavailable"; readonly reason: string };

const TAIL = "Infracost list prices; informational, not part of the approval";
const DECIMAL = /^-?\d+(?:\.\d+)?$/;
const CURRENCY = /^[A-Z]{3}$/;

export function unavailable(reason: string): InfracostResult {
  return { kind: "unavailable", reason };
}

/** A decimal string, `null` (Infracost reported nothing), or `undefined` (not a valid value). */
function decimal(v: unknown): number | null | undefined {
  if (v === null) return null;
  if (typeof v !== "string" || !DECIMAL.test(v)) return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** The magnitude with its currency (`$12.00`, `EUR 12.00`). */
function magnitude(currency: string, n: number): string {
  const abs = Math.abs(n).toFixed(2);
  return currency === "USD" ? `$${abs}` : `${currency} ${abs}`;
}

/** An amount keeping its sign (`-$12.00` for a credit). */
function money(currency: string, n: number): string {
  return `${n < 0 ? "-" : ""}${magnitude(currency, n)}`;
}

/** A difference, always signed exactly once (`+$20.50`, `-$42.50`). */
function signed(currency: string, n: number): string {
  return `${n < 0 ? "-" : "+"}${magnitude(currency, n)}`;
}

function safeVersion(v: unknown): string {
  if (typeof v !== "string" && typeof v !== "number") return "unknown";
  return String(v)
    .replaceAll(/[^\w.-]/g, "")
    .slice(0, 20);
}

function unsupportedNote(summary: unknown): string {
  if (summary === null || typeof summary !== "object") return "";
  const n = (summary as Record<string, unknown>)["totalUnsupportedResources"];
  if (typeof n !== "number" || !Number.isInteger(n) || n <= 0) return "";
  return `; ${n} resource${n === 1 ? "" : "s"} not priced by Infracost`;
}

/** True when any project carries a non-empty `metadata.errors` (Infracost could not read part of the plan). */
function projectErrors(projects: unknown): boolean {
  if (!Array.isArray(projects)) return false;
  return projects.some((p) => {
    const meta =
      p !== null && typeof p === "object" ? (p as Record<string, unknown>)["metadata"] : undefined;
    const errors =
      meta !== null && typeof meta === "object"
        ? (meta as Record<string, unknown>)["errors"]
        : undefined;
    return Array.isArray(errors) && errors.length > 0;
  });
}

export function parseInfracostOutput(stdout: string): InfracostResult {
  let root: unknown;
  try {
    root = JSON.parse(stdout);
  } catch {
    return unavailable("Infracost's output could not be read");
  }
  if (root === null || typeof root !== "object" || Array.isArray(root)) {
    return unavailable("Infracost's output could not be read");
  }
  const o = root as Record<string, unknown>;
  if (o["version"] !== "0.2") {
    return unavailable(
      `unsupported Infracost output (version ${safeVersion(o["version"])}); Nimbus supports the v0.10 CLI`,
    );
  }
  if (projectErrors(o["projects"])) return unavailable("Infracost reported errors for this plan");
  const currency = o["currency"];
  if (typeof currency !== "string" || !CURRENCY.test(currency)) {
    return unavailable("Infracost reported no valid currency");
  }
  const total = decimal(o["totalMonthlyCost"]);
  const past = decimal(o["pastTotalMonthlyCost"]);
  const diff = decimal(o["diffTotalMonthlyCost"]);
  if (total === null || total === undefined || past === undefined || diff === undefined) {
    return unavailable("Infracost reported no monthly total");
  }
  const head =
    past === null || diff === null
      ? `monthly ${money(currency, total)}`
      : `monthly ${money(currency, past)} → ${money(currency, total)} (${signed(currency, diff)}/month)`;
  return { kind: "estimate", text: `${head}, ${TAIL}${unsupportedNote(o["summary"])}` };
}
