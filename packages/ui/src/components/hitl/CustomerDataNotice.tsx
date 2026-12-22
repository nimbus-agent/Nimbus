/** The text the gateway asks for when a mail sends customer data to someone else, or was not checked (`guard/mail-escalation.ts`). */
const GUARD_MAIL_CONFIRM_TEXT = "send customer data";

/**
 * The gateway's customer-data lines for a mail: a heading, then the records the message's data came from, or why it
 * could not be checked. Read only when the gateway asked for its own typed text, so an action's payload that happens
 * to carry a `customerData` key is never shown as the guard speaking.
 */
export function customerDataLines(
  details: Record<string, unknown> | undefined,
  confirmText: string | undefined,
): readonly string[] {
  const lines = confirmText === GUARD_MAIL_CONFIRM_TEXT ? details?.["customerData"] : undefined;
  return Array.isArray(lines) ? lines.filter((l): l is string => typeof l === "string") : [];
}

export function CustomerDataNotice({ lines }: { readonly lines: readonly string[] }) {
  return (
    <pre
      data-testid="customer-data"
      className="whitespace-pre-wrap break-words font-mono text-xs border border-[var(--color-border)] rounded p-2"
      style={{ maxHeight: 200, overflow: "auto" }}
    >
      {lines.join("\n")}
    </pre>
  );
}
