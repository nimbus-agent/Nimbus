const NAMED_ROWS = 5;

/**
 * What a gap in the audit log is, for the owner: an entry that `nimbus db repair` wrote without its checksum. The
 * entries around it are checked, but nothing can prove that none is missing there, so the check still fails.
 */
export function auditGapText(gaps: readonly number[]): string {
  const named = gaps.slice(0, NAMED_ROWS).map(String).join(", ");
  const more = gaps.length > NAMED_ROWS ? ` and ${String(gaps.length - NAMED_ROWS)} more` : "";
  const one = gaps.length === 1;
  return (
    `${one ? "Row" : "Rows"} ${named}${more} ${one ? "was" : "were"} written by \`nimbus db repair\` without ` +
    `${one ? "its checksum" : "their checksums"} (a fault of versions up to 12.27.0). ` +
    `Whether entries are missing at ${one ? "this place" : "these places"} cannot be proved.`
  );
}
