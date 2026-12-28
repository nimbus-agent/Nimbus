/** The graph predicate fields, with a debounced count of what they match now for the chosen condition. */

import { useEffect, useRef, useState } from "react";
import { createIpcClient } from "../../ipc/client";
import type { CandidateRelation, GraphRelationKind } from "../../ipc/types";
import type { ConditionType } from "./condition-types";
import { buildGraphPredicateJson, type GraphPredicateFields } from "./graph-predicate";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const VALIDATE_DEBOUNCE_MS = 500;

interface GraphConditionBuilderProps {
  readonly conditionType: ConditionType;
  readonly value: GraphPredicateFields;
  readonly onChange: (v: GraphPredicateFields) => void;
  readonly candidateRelations: readonly CandidateRelation[];
}

export function GraphConditionBuilder({
  conditionType,
  value,
  onChange,
  candidateRelations,
}: GraphConditionBuilderProps) {
  const [validationResult, setValidationResult] = useState<
    { matchCount: number } | { error: string } | null
  >(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!value.relation || !value.targetType.trim() || !value.targetId.trim()) {
      setValidationResult(null);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      try {
        const res = await createIpcClient().watcherValidateCondition({
          graphPredicateJson: buildGraphPredicateJson(value),
          conditionType,
          sinceMs: Date.now() - THIRTY_DAYS_MS,
        });
        setValidationResult({ matchCount: res.matchCount });
      } catch (err) {
        setValidationResult({ error: err instanceof Error ? err.message : String(err) });
      }
    }, VALIDATE_DEBOUNCE_MS);
    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [conditionType, value]);

  return (
    <div className="flex flex-col gap-3">
      <label className="flex flex-col gap-1 text-sm">
        <span>Relation</span>
        <select
          aria-label="Graph relation"
          className="border rounded px-2 py-1"
          value={value.relation}
          onChange={(e) => onChange({ ...value, relation: e.target.value as GraphRelationKind })}
        >
          {candidateRelations.map((r) => (
            <option key={r.relation} value={r.relation} title={r.description}>
              {r.relation}
            </option>
          ))}
        </select>
        {candidateRelations.find((r) => r.relation === value.relation) && (
          <span className="text-xs text-[var(--color-fg-muted)]">
            {candidateRelations.find((r) => r.relation === value.relation)?.description}
          </span>
        )}
      </label>

      <label className="flex flex-col gap-1 text-sm">
        <span>Target entity type</span>
        <input
          aria-label="Target entity type"
          placeholder="person"
          className="border rounded px-2 py-1"
          value={value.targetType}
          onChange={(e) => onChange({ ...value, targetType: e.target.value })}
        />
      </label>

      <label className="flex flex-col gap-1 text-sm">
        <span>Target entity ID</span>
        <input
          aria-label="Target entity ID"
          placeholder="the person's id, from: nimbus people search <name>"
          className="border rounded px-2 py-1"
          value={value.targetId}
          onChange={(e) => onChange({ ...value, targetId: e.target.value })}
        />
      </label>

      {validationResult !== null && (
        <p
          data-testid="validation-result"
          className={
            "error" in validationResult
              ? "text-[var(--color-danger-text)] text-xs"
              : "text-[var(--color-ok)] text-xs"
          }
        >
          {"error" in validationResult
            ? validationResult.error
            : `${validationResult.matchCount} matching item(s) in the last 30 days`}
        </p>
      )}
    </div>
  );
}
