/** The labelled rows of a connector-write preview. Long values collapse, never cut. */

import { type ReactNode, useState } from "react";

/** A value longer than this is collapsed behind "Show full" (never cut: the whole value is one click away). */
const COLLAPSE_AT = 2000;

export type FieldKind = "text" | "markdown" | "list" | "secret";

export interface Row {
  id: string;
  label: string;
  kind: FieldKind;
  value: string;
}

function LongText({ value }: { readonly value: string }): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const points = Array.from(value);
  if (points.length <= COLLAPSE_AT) return <>{value}</>;
  return (
    <>
      {expanded ? value : `${points.slice(0, COLLAPSE_AT).join("")}…`}
      <span className="block text-xs text-[var(--color-fg-muted)]">
        {points.length.toLocaleString("en-US")} characters
      </span>
      <button
        type="button"
        className="text-[var(--color-accent)] underline"
        onClick={() => setExpanded((x) => !x)}
      >
        {expanded ? "Hide" : "Show full"}
      </button>
    </>
  );
}

function RowValue({ row, full }: { readonly row: Row; readonly full: boolean }): ReactNode {
  // A plan-bound write's values (the CloudFormation template above all) are never collapsed: the
  // owner must be able to read every character they are about to approve, in a bounded scroll box.
  if (full) {
    return (
      <div className="max-h-96 overflow-auto rounded border border-[var(--color-border)] p-2">
        <pre
          data-testid="connector-write-full-value"
          className="whitespace-pre-wrap break-words font-mono text-xs"
        >
          {row.value}
        </pre>
      </div>
    );
  }
  // Markdown is shown as plain preformatted text (ruling P2): no HTML, images or links are rendered.
  if (row.kind === "markdown") {
    return (
      <pre className="whitespace-pre-wrap break-words font-mono text-xs">
        <LongText value={row.value} />
      </pre>
    );
  }
  return (
    <span className="whitespace-pre-wrap break-words">
      <LongText value={row.value} />
    </span>
  );
}

export function Rows({
  rows,
  full = false,
}: {
  readonly rows: readonly Row[];
  readonly full?: boolean;
}): ReactNode {
  return (
    <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1 text-sm">
      {rows.map((r) => (
        <div key={r.id} className="contents">
          <dt className="text-[var(--color-fg-muted)] break-words">{r.label}</dt>
          <dd className="text-[var(--color-fg)] break-words">
            <RowValue row={r} full={full} />
          </dd>
        </div>
      ))}
    </dl>
  );
}
