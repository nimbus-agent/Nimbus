import { invoke } from "@tauri-apps/api/core";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createIpcClient } from "../../ipc/client";
import { BENCH_REQUEST_ID, reportPaint } from "../../lib/bench-paint";
import { useNimbusStore } from "../../store";
import {
  isConnectorWriteDetails,
  isDiffMalformed,
  isPlanBoundAction,
  isPlanMalformed,
} from "./ConnectorWritePreview";
import { CustomerDataNotice, customerDataLines } from "./CustomerDataNotice";
import { ConfirmField } from "./HitlPopupPage/ConfirmField";
import { usePopupFocus } from "./HitlPopupPage/usePopupFocus";
import { StructuredPreview } from "./StructuredPreview";

export function HitlPopupPage(): ReactNode {
  const pending = useNimbusStore((s) => s.pending);
  const resolve = useNimbusStore((s) => s.resolve);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [typed, setTyped] = useState("");

  // The S5 benchmark's synthetic request is the one shown while present (only under
  // NIMBUS_BENCH=1), so a real approval that arrived first cannot hide the request being measured.
  const head = pending.find((p) => p.requestId === BENCH_REQUEST_ID) ?? pending[0];
  const more = pending.length > 1 ? pending.length - 1 : 0;
  const approveRef = useRef<HTMLButtonElement>(null);
  const rejectRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLInputElement>(null);

  // The type is the gateway's own `actionType` on `consent.request`, and nothing else: not a key of
  // the payload (the payload is the action's data) and not the prompt text (it embeds that data).
  const action = head?.actionType;
  const actionProps = action === undefined ? {} : { action };
  const isMigrate = action === "extension.migrate";
  // The gateway renders a role pack's prompt itself — the pack's exact defaults text — and it is
  // multi-line, so it is shown verbatim in a bounded scroll box rather than as a heading.
  const isPackInstall = action === "pack.install";
  // A preview the gateway built for this very action: the heading is fixed, the body shows the write.
  const isConnectorWrite = isConnectorWriteDetails(head?.details, action);
  // A Wave 4 write: the owner approves only by typing this text exactly (no trim, no case fold).
  // The gateway judges the answer; this page only withholds the button until it matches.
  const confirmText =
    head?.confirmText !== undefined && head.confirmText !== "" ? head.confirmText : undefined;
  const customerData = customerDataLines(head?.details, confirmText);
  // A `diff` the page cannot read, or a commit with no `diff` at all, keeps Approve disabled
  // whatever is typed (D1c); the same for a `plan` of a plan-bound IaC write (D2).
  // A plan-bound write with NO confirm text is never "matched": there is nothing to type, so
  // nothing proves the owner read the target (D2).
  const typedMatches =
    (confirmText === undefined ? !isPlanBoundAction(action) : typed === confirmText) &&
    !isDiffMalformed(head?.details, action) &&
    !isPlanMalformed(head?.details, action);

  usePopupFocus(head, { approve: approveRef, reject: rejectRef, confirm: confirmRef });

  // Perf surface S5: the shell's synthetic request has been painted (inert outside NIMBUS_BENCH=1).
  useEffect(() => {
    if (head?.requestId !== BENCH_REQUEST_ID) return;
    return reportPaint("hitl-popup");
  }, [head?.requestId]);

  // A queued request replaces `pending[0]` without remounting: never carry typed text across.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset on the request id only
  useEffect(() => {
    setTyped("");
  }, [head?.requestId]);

  useEffect(() => {
    if (pending.length === 0) {
      const id = setTimeout(() => {
        invoke("close_hitl_popup").catch(() => undefined);
      }, 500);
      return () => clearTimeout(id);
    }
    return undefined;
  }, [pending.length]);

  async function decide(approved: boolean): Promise<void> {
    // The S5 benchmark's synthetic request is the shell's alone: an answer never goes to a gateway.
    if (!head || head.requestId === BENCH_REQUEST_ID) return;
    setBusy(true);
    setError(null);
    try {
      if (confirmText === undefined) {
        await createIpcClient().consentRespond(head.requestId, approved);
      } else {
        await createIpcClient().consentRespond(head.requestId, approved, approved ? typed : "");
      }
      resolve(head.requestId, approved);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (!head) {
    return <div className="p-5 text-[var(--color-fg-muted)] text-sm">No pending requests.</div>;
  }

  return (
    <div className="p-5 space-y-4">
      <header>
        <h2 className="text-base font-medium text-[var(--color-fg)]">
          {packHeading(isMigrate, isPackInstall, isConnectorWrite, head.prompt)}
        </h2>
      </header>
      {isPackInstall ? (
        <pre
          data-testid="pack-install-prompt"
          className="whitespace-pre-wrap break-words font-mono text-xs border border-[var(--color-border)] rounded p-2"
          style={{ maxHeight: 200, overflow: "auto" }}
        >
          {head.prompt}
        </pre>
      ) : (
        <StructuredPreview details={head.details} {...actionProps} />
      )}
      {customerData.length > 0 && <CustomerDataNotice lines={customerData} />}
      {confirmText !== undefined && (
        <ConfirmField
          confirmText={confirmText}
          typed={typed}
          disabled={busy}
          inputRef={confirmRef}
          onTyped={setTyped}
        />
      )}
      {error && (
        <div className="text-[var(--color-error)] text-xs" role="alert">
          {error}
        </div>
      )}
      <footer className="flex justify-end gap-2">
        <button
          ref={rejectRef}
          type="button"
          className="px-3 py-1 border border-[var(--color-border)] rounded text-[var(--color-fg-muted)]"
          disabled={busy}
          onClick={() => decide(false)}
        >
          Reject
        </button>
        <button
          ref={approveRef}
          type="button"
          className="px-3 py-1 bg-[var(--color-accent)] text-[var(--color-accent-fg)] rounded"
          disabled={busy || !typedMatches}
          onClick={() => decide(true)}
        >
          Approve
        </button>
      </footer>
      {more > 0 && <p className="text-xs text-[var(--color-fg-muted)]">+{more} more pending</p>}
    </div>
  );
}

function packHeading(
  isMigrate: boolean,
  isPackInstall: boolean,
  isConnectorWrite: boolean,
  prompt: string,
): string {
  if (isMigrate) return "Keep this connector as a signed extension?";
  if (isPackInstall) return "Install this role pack?";
  if (isConnectorWrite) return "Approve this connector write?";
  return prompt;
}
