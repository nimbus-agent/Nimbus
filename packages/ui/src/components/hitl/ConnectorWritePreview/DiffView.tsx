/** The diff of a multi-file commit, shown in full. */

import type { ReactNode } from "react";
import { readDiff } from "./diff.ts";

/**
 * The diff, shown in FULL: every file expanded, ONE `<pre>` text node per file (no per-line
 * elements, no collapse, never cut), inside a bounded scroll box. Text nodes only (I8). Malformed
 * input is an error and nothing else (see {@link isDiffMalformed}).
 */
export function DiffView({ raw }: { readonly raw: unknown }): ReactNode {
  if (raw === undefined) return null;
  const diff = readDiff(raw);
  if (diff === undefined) {
    return (
      <p
        data-testid="connector-write-diff-error"
        role="alert"
        className="text-sm text-[var(--color-error)]"
      >
        The change could not be displayed in full, so it cannot be approved here. Reject it.
      </p>
    );
  }
  const n = diff.files.length;
  return (
    <section data-testid="connector-write-diff" className="flex flex-col gap-1">
      <h3 className="text-sm font-semibold">
        Changes: {n} {n === 1 ? "file" : "files"}, +{diff.additions} -{diff.deletions}
      </h3>
      <div className="max-h-96 overflow-auto rounded border border-[var(--color-border)] p-2">
        {diff.files.map((file) => (
          <pre
            key={file.path}
            data-testid="connector-write-diff-file"
            className="whitespace-pre-wrap break-words font-mono text-xs"
          >
            {file.text}
          </pre>
        ))}
      </div>
      <p className="text-xs text-[var(--color-fg-muted)]">
        End of diff: {n} {n === 1 ? "file" : "files"}, +{diff.additions} -{diff.deletions}
      </p>
    </section>
  );
}
