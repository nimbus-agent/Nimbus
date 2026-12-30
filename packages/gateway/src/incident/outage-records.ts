import { THREAT_SOURCES } from "./threat-sources.ts";

const THREATS = THREAT_SOURCES.map((s) => `'${s.service}'`).join(", ");

/**
 * The incident records without those of security threats, to stand where a table's name stands in a SELECT. Whatever reads
 * incident records reads this, never the table (I75, static D61): a threat's record is for the owner's command line and
 * desktop app alone, and `owner-records.ts` is the way to it. SQLite dissolves it, so the table's indexes stay in use.
 */
export const OUTAGE_RECORDS = `(SELECT * FROM incident_record WHERE trigger_service NOT IN (${THREATS}))`;
