const REVERT_SUFFIX = /^ \(#\d+\)$/;

/** `candidate` is exactly `Revert "<title>"`, optionally followed by ` (#<digits>)`. No substring match. */
export function isRevertTitle(candidate: string, title: string): boolean {
  const head = `Revert "${title}"`;
  if (!candidate.startsWith(head)) return false;
  const rest = candidate.slice(head.length);
  return rest === "" || REVERT_SUFFIX.test(rest);
}
