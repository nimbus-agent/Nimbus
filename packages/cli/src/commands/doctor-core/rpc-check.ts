/** The shape every gateway-backed `nimbus doctor` check shares: ask, then print what the answer says. */

export interface DoctorCheckReport {
  readonly lines: readonly string[];
  readonly exit: number;
}

type Answer =
  | { readonly answered: true; readonly raw: unknown }
  | { readonly answered: false; readonly exit: number };

/** JSON-RPC -32601: the gateway does not serve the method (an older binary). */
function isMethodNotFound(e: unknown): boolean {
  return typeof e === "object" && e !== null && "code" in e && e.code === -32601;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * An older gateway that does not serve the method is quiet. Any other failure prints
 * `[warn] <failed> (…)`: a check that did not complete must not read as healthy.
 */
export async function askGateway(failed: string, ask: () => Promise<unknown>): Promise<Answer> {
  try {
    return { answered: true, raw: await ask() };
  } catch (e) {
    if (isMethodNotFound(e)) return { answered: false, exit: 0 };
    console.log(`[warn] ${failed} (${messageOf(e)}).`);
    return { answered: false, exit: 1 };
  }
}

/** A malformed reply is reported, not thrown, so one bad section cannot hide the rest of the sweep. */
export function printReport(section: string, render: () => DoctorCheckReport): number {
  try {
    const { lines, exit } = render();
    for (const l of lines) console.log(l);
    return exit;
  } catch (e) {
    console.log(`[warn] ${section}: ${messageOf(e)}`);
    return 1;
  }
}
