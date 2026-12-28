import type { ReactNode } from "react";

interface ListTableProps {
  readonly isLoading: boolean;
  readonly error: string | null;
  /** Column titles, in order; an empty title is a column of row actions. */
  readonly headers: readonly string[];
  /** The body rows, or `undefined` until the list has arrived (no table is drawn then). */
  readonly rows: ReactNode | undefined;
}

/** A list page's loading line, its failure and its table. */
export function ListTable({ isLoading, error, headers, rows }: ListTableProps) {
  return (
    <>
      {isLoading && <p className="text-[var(--color-fg-muted)] text-sm">Loading…</p>}
      {error && <p className="text-[var(--color-danger-text)] text-sm">{error}</p>}

      {rows !== undefined && (
        <table className="w-full text-left border-collapse">
          <thead>
            <tr className="border-b text-sm text-[var(--color-fg-muted)]">
              {headers.map((h) => (
                <th key={h} className="py-2 px-3">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>{rows}</tbody>
        </table>
      )}
    </>
  );
}
