// What Nimbus takes from the labels and annotations of an alert, however the tool lists it. Pure.

import { isRecord } from "../../util/json-object.ts";
import { type AlertKey, cleanLabel } from "./alert-episodes.ts";

export function alertKeyOf(
  labels: Readonly<Record<string, unknown>>,
  serviceLabel: string,
): AlertKey {
  return {
    name: cleanLabel(labels["alertname"]),
    service: cleanLabel(labels[serviceLabel]),
    environment: cleanLabel(labels["environment"]) || cleanLabel(labels["env"]),
    severity: cleanLabel(labels["severity"]),
  };
}

/**
 * The summary, where all instances of an alert have the same one: a text that differs usually names a server,
 * and an item stands for all of them. Takes the annotations of each.
 */
export function commonSummary(annotations: readonly unknown[]): string | undefined {
  const texts = new Set(
    annotations.map((a) => {
      const summary = isRecord(a) ? a["summary"] : undefined;
      return typeof summary === "string" ? summary : "";
    }),
  );
  const [only] = texts;
  return texts.size === 1 ? cleanLabel(only) || undefined : undefined;
}
