/** `nimbus doctor`'s Bun runtime line (moved out of `doctor-core.ts`, which is at its size cap). */

const MIN_BUN_MAJOR = 1;
const MIN_BUN_MINOR = 2;

/**
 * Whether `version` meets the minimum. A version string this cannot parse passes rather than
 * fails. Takes the version as a parameter, rather than reading `Bun.version` itself, so the check
 * is testable on a current runtime — `Bun.version` is a non-configurable property.
 */
export function bunVersionOk(version: string): boolean {
  const m = /^(\d+)\.(\d+)\./.exec(version);
  if (m === null) {
    return true;
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > MIN_BUN_MAJOR || (major === MIN_BUN_MAJOR && minor >= MIN_BUN_MINOR);
}

export function doctorPrintBunCheck(version: string = Bun.version): number {
  console.log(`Runtime: Bun ${version}`);
  if (bunVersionOk(version)) {
    console.log("[ok] Bun version meets minimum.");
    return 0;
  }
  console.log(
    `[fail] Nimbus expects Bun >= ${String(MIN_BUN_MAJOR)}.${String(MIN_BUN_MINOR)} (see repository README).`,
  );
  return 2;
}
