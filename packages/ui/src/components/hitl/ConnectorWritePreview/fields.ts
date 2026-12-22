/** The preview's header, fields and other fields, read into rows. */

import { asRecord, asText } from "../payload-read.ts";
import type { FieldKind, Row } from "./rows.tsx";

/** The gateway sends strings; anything else is shown as compact JSON rather than dropped. */
function valueText(v: unknown): string {
  if (typeof v === "string") return v;
  return JSON.stringify(v) ?? "";
}

function readKind(v: unknown): FieldKind {
  return v === "markdown" || v === "list" || v === "secret" ? v : "text";
}

export function readFields(v: unknown): Row[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((entry, i) => {
    const rec = asRecord(entry);
    const label = asText(rec["label"]);
    if (label === undefined) return [];
    return [
      { id: `f${i}`, label, kind: readKind(rec["kind"]), value: valueText(rec["value"]) } as Row,
    ];
  });
}

export function readOtherFields(v: unknown): Row[] {
  if (!Array.isArray(v)) return [];
  return v.flatMap((entry, i) => {
    const rec = asRecord(entry);
    const key = rec["key"];
    if (typeof key !== "string") return [];
    return [
      {
        id: `o${i}`,
        label: key === "" ? "(empty key)" : key,
        kind: "text",
        value: valueText(rec["value"]),
      } as Row,
    ];
  });
}

export function headerRows(details: Record<string, unknown>): Row[] {
  const credential = asText(asRecord(details["destination"])["credential"]);
  const entries: ReadonlyArray<[string, string, string | undefined]> = [
    ["service", "Service", asText(details["service"])],
    ["credential", "Credential", credential],
    ["target", "Target", asText(details["target"])],
  ];
  return entries.flatMap(([id, label, value]) =>
    value === undefined ? [] : [{ id, label, kind: "text", value } as Row],
  );
}
