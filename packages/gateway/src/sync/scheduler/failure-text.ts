/** The text a failed sync is recorded and reported with. */

const MAX_SYNC_FAILURE_MSG = 2048;

function genericSyncErrorMessage(): string {
  return "Sync failed";
}

export function syncFailureUserMessage(err: unknown): string {
  let raw: string;
  if (err instanceof Error) {
    raw = err.message.trim() === "" ? err.name : err.message;
  } else if (typeof err === "string") {
    raw = err;
  } else {
    raw = String(err);
    if (raw === "[object Object]") {
      return genericSyncErrorMessage();
    }
  }
  const t = raw.trim();
  if (t === "") {
    return genericSyncErrorMessage();
  }
  return t.length > MAX_SYNC_FAILURE_MSG ? `${t.slice(0, MAX_SYNC_FAILURE_MSG)}…` : t;
}

export function toRejectionError(err: unknown): Error {
  if (err instanceof Error) {
    return err;
  }
  return new Error(syncFailureUserMessage(err));
}
