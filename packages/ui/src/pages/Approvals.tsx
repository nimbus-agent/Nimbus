import type { ReactNode } from "react";
import { Link, useSearchParams } from "react-router";
import { ProposalDetail } from "../components/approvals/ProposalDetail";
import { formatTimeLeft } from "../components/captures/format";
import { PageHeader } from "../components/chrome/PageHeader";
import { type LastApproval, type Proposal, useApprovals } from "../hooks/useApprovals";
import { showInvisible } from "../lib/escape-invisible";

/**
 * Actions that outside agents proposed and that wait for the owner (I28). The page reads and
 * declines; approving goes through the shell's own dialogs (`approveProposal`, I7).
 */
export function Approvals(): ReactNode {
  const { proposals, error, refetch, last } = useApprovals();
  const [search] = useSearchParams();
  const selectedId = search.get("id");
  return (
    <>
      <PageHeader title="Approvals" />
      <div className="p-6 space-y-4">
        <div className="flex items-start gap-2 text-xs">
          <p className="text-[var(--color-fg-muted)]">
            Outside agents ask to do these. Approve opens a system dialog with the whole action,
            then the usual confirmation. A program running under your account could imitate this
            app.
          </p>
          <button
            type="button"
            onClick={refetch}
            className="ml-auto px-2 py-1 rounded-md border border-[var(--color-border)]"
          >
            Refresh
          </button>
        </div>
        {error !== null && (
          <p role="alert" className="text-xs">
            {`Could not load the proposals: ${showInvisible(error)}${proposals === null ? "" : ". Showing the last list that loaded."}`}
          </p>
        )}
        {last !== null && (last.ended === null || last.id !== selectedId) && <Last last={last} />}
        <div className="grid grid-cols-[minmax(220px,1fr)_2fr] gap-4">
          <List proposals={proposals} failed={error !== null} selectedId={selectedId} />
          {selectedId !== null && <ProposalDetail key={selectedId} id={selectedId} />}
        </div>
      </div>
    </>
  );
}

/** The approval under way, or how the last one ended when its proposal is not the one shown. */
function Last({ last }: { readonly last: LastApproval }): ReactNode {
  const how =
    last.ended ??
    "not finished yet. Answer its dialogs if one is open. If not, the action is still running, and you can approve the next one when it is done.";
  return (
    <p data-testid="last-approval" aria-live="polite" className="text-xs">
      {showInvisible(`${last.actionType}: ${how}`)}
    </p>
  );
}

function List(props: {
  readonly proposals: readonly Proposal[] | null;
  readonly failed: boolean;
  readonly selectedId: string | null;
}): ReactNode {
  if (props.proposals === null) {
    return <p className="text-sm">{props.failed ? "" : "Loading…"}</p>;
  }
  if (props.proposals.length === 0) return <p className="text-sm">No agent is waiting for you.</p>;
  const now = Date.now();
  return (
    <ul
      aria-label="Waiting proposals"
      className="divide-y divide-[var(--color-border)] border border-[var(--color-border)] rounded-md self-start"
    >
      {props.proposals.map((p) => (
        <li key={p.id}>
          <Link
            to={{ search: `?id=${encodeURIComponent(p.id)}` }}
            aria-current={p.id === props.selectedId ? "true" : undefined}
            className={`block px-3 py-2 text-xs ${p.id === props.selectedId ? "bg-[rgba(120,144,255,0.15)]" : ""}`}
          >
            <div className="truncate">{showInvisible(p.actionType)}</div>
            <div className="flex flex-wrap gap-2 text-[var(--color-fg-muted)]">
              <span>{p.label === null ? "no name given" : showInvisible(p.label)}</span>
              <span>{formatTimeLeft(p.expiresAt, now)}</span>
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}
