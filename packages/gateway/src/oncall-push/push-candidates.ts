import type { Database } from "bun:sqlite";
import { CANDIDATES_HEADING, renderCandidates } from "../agents/_lib/incident-candidates-render.ts";
import type { IncidentRecordV1 } from "../incident/incident-record-types.ts";
import { recordCandidates } from "../incident/record-candidates.ts";

/**
 * The deployments that may matter, as of this push, for the PUSHED copy of a brief; "" for a record that has
 * none. A failure is one line: it never fails a push. The record was just assembled, so it holds its list and
 * the settings are not needed.
 */
export function candidatesPart(db: Database, recordJson: string): string {
  try {
    const read = recordCandidates(db, JSON.parse(recordJson) as IncidentRecordV1, null);
    return read === null ? "" : renderCandidates(read);
  } catch {
    return `${CANDIDATES_HEADING}\n\n_They could not be read this time; \`nimbus incident show\` has the live view._`;
  }
}
