import { writeFileSync } from "node:fs";

/**
 * Makes the calling process the kernel OOM killer's preferred victim, best effort: a child that
 * parses hostile input (the PDF extractor) should die before the gateway does. Linux only, where
 * it writes `1000` to `/proc/self/oom_score_adj`; every other platform has no equivalent and this
 * is a no-op. A refused write (no permission, no procfs) is ignored: the child process boundary is
 * the isolation that matters, this only picks the victim.
 *
 * A standalone PAL function rather than a `PlatformServices` member: its caller is a sandboxed
 * one-shot child role, which must not build `PlatformServices` (that graph reaches the Vault, and
 * `entry-graph.test.ts` holds the role away from it).
 */
export function preferAsOomVictim(
  os: NodeJS.Platform = process.platform,
  write: (path: string, value: string) => void = writeFileSync,
): void {
  if (os !== "linux") return;
  try {
    write("/proc/self/oom_score_adj", "1000");
  } catch {
    /* best effort: not permitted here */
  }
}
