import { type ReactNode, useState } from "react";
import { type ProposalDetail as Detail, useApprovals, useProposal } from "../../hooks/useApprovals";
import { createIpcClient } from "../../ipc/client";
import { showInvisible } from "../../lib/escape-invisible";

/**
 * One proposal, in full. Every string is the agent's or could quote it, so all go through
 * showInvisible and none is a link. Approve only ASKS the shell: the system's own dialogs come next.
 */
export function ProposalDetail({ id }: { readonly id: string }): ReactNode {
  const { proposal, error, refetch } = useProposal(id);
  if (proposal?.id !== id) return <NotLoaded id={id} error={error} />;
  return (
    <article aria-label="Proposal" className="space-y-3 text-sm">
      {error !== null && (
        <p role="alert" className="text-xs">
          {`Could not refresh: ${showInvisible(error)}. Showing the last version that loaded.`}
        </p>
      )}
      <h2 className="font-medium break-all">{showInvisible(proposal.actionType)}</h2>
      <Fields p={proposal} />
      <Actions p={proposal} onSettled={refetch} />
      <section className="space-y-1">
        <h3 className="text-xs font-medium">What will be sent</h3>
        <pre
          data-testid="proposal-input"
          className="whitespace-pre-wrap break-words font-mono text-xs border border-[var(--color-border)] rounded-md p-3"
        >
          {showInvisible(proposal.inputLines.join("\n"))}
        </pre>
      </section>
    </article>
  );
}

/** Before the proposal is there: how its approval ended, when it has one, stays in view. */
function NotLoaded(props: { readonly id: string; readonly error: string | null }): ReactNode {
  const { last } = useApprovals();
  const ended = last?.id === props.id ? last.ended : null;
  return (
    <div className="space-y-2 text-sm">
      {props.error === null ? (
        <p className="text-[var(--color-fg-muted)]">Loading…</p>
      ) : (
        <p role="alert">{`Could not load this proposal: ${showInvisible(props.error)}`}</p>
      )}
      {ended !== null && <Outcome text={ended} />}
    </div>
  );
}

function Outcome({ text }: { readonly text: string }): ReactNode {
  return <output className="block text-xs">{showInvisible(text)}</output>;
}

function Fields({ p }: { readonly p: Detail }): ReactNode {
  const source = p.labelSource === "kit" ? "from its setup file" : "the name it gave";
  const who = p.label === null ? "no name given" : showInvisible(p.label);
  const rows: [string, string][] = [
    ["proposed by", `${who} (not verified, ${source})`],
    ["agent's summary (not verified)", showInvisible(p.summary)],
    ["state", showInvisible(p.state)],
    ["created", new Date(p.createdAt).toLocaleString()],
    ["expires", new Date(p.expiresAt).toLocaleString()],
  ];
  if (p.wave !== null) rows.splice(2, 0, ["write wave", String(p.wave)]);
  return (
    <dl className="grid grid-cols-[max-content_1fr] gap-x-3 gap-y-1 text-xs">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-[var(--color-fg-muted)]">{k}</dt>
          <dd className="break-all">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function Actions(props: { readonly p: Detail; readonly onSettled: () => void }): ReactNode {
  const { p, onSettled } = props;
  const { last, approve } = useApprovals();
  const [declining, setDeclining] = useState(false);
  const [declined, setDeclined] = useState<string | null>(null);
  const waiting = p.state === "proposed";
  const underWay = last !== null && last.ended === null;
  const mine = last?.id === p.id;
  const message = declined ?? (mine ? last.ended : null);

  async function onApprove(): Promise<void> {
    setDeclined(null);
    await approve(p);
    onSettled();
  }
  async function onDecline(): Promise<void> {
    setDeclining(true);
    setDeclined(null);
    try {
      await createIpcClient().call("approvals.decline", { id: p.id });
      setDeclined("Declined. Nothing was run.");
    } catch (e) {
      setDeclined(e instanceof Error ? e.message : String(e));
    } finally {
      setDeclining(false);
      onSettled();
    }
  }

  return (
    <section className="space-y-2">
      {waiting && (
        <div className="flex gap-2 text-xs">
          <button
            type="button"
            disabled={declining || (mine && underWay)}
            onClick={onDecline}
            className="px-3 py-1 border border-[var(--color-border)] rounded"
          >
            Decline
          </button>
          <button
            type="button"
            disabled={declining || underWay}
            onClick={onApprove}
            className="px-3 py-1 bg-[var(--color-accent)] text-[var(--color-accent-fg)] rounded"
          >
            Approve…
          </button>
        </div>
      )}
      {waiting && p.typedConfirm && (
        <p className="text-xs">High-risk action: you will be asked to type a confirmation.</p>
      )}
      {message !== null && <Outcome text={message} />}
    </section>
  );
}
