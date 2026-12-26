// What a health event turns the stored row into: the next state, the retry and backoff times, the
// error text and the history reason. Pure apart from the backoff jitter.

import type { SyncStateHealthRow } from "./rows.ts";
import type { ConnectorHealthState, HealthEvent } from "./types.ts";

function jitterBelowMs(maxExclusive: number): number {
  const word = new Uint32Array(1);
  crypto.getRandomValues(word);
  const u = word[0] ?? 0;
  return (u / 2 ** 32) * maxExclusive;
}

const MAX_ERROR_LENGTH = 512;

function truncate(s: string): string {
  return s.length > MAX_ERROR_LENGTH ? `${s.slice(0, MAX_ERROR_LENGTH - 3)}...` : s;
}

export type HealthEventWithStateChange = Exclude<
  HealthEvent,
  { type: "skipped_offline" } | { type: "not_configured" } | { type: "configured" }
>;

function nextState(event: HealthEventWithStateChange, maxAttempts: number): ConnectorHealthState {
  switch (event.type) {
    case "sync_success":
      return "healthy";
    case "rate_limited":
      return "rate_limited";
    case "unauthenticated":
      return "unauthenticated";
    case "transient_error":
      return event.attempt >= maxAttempts ? "error" : "degraded";
    case "persistent_error":
      return "error";
    case "paused":
      return "paused";
    case "resumed":
      return "healthy";
    case "reauthenticated":
      return "healthy";
  }
}

export type HealthPatch = {
  state: ConnectorHealthState;
  retryAfterMs: number | null;
  backoffUntilMs: number | null;
  backoffAttempt: number;
  lastError: string | null;
  reason: string | null;
};

export function healthPatchFor(
  event: HealthEventWithStateChange,
  current: SyncStateHealthRow | null,
  now: number,
  maxAttempts: number,
): HealthPatch {
  const to = nextState(event, maxAttempts);

  let retryAfterMs: number | null = current?.retry_after ?? null;
  let backoffUntilMs: number | null = current?.backoff_until ?? null;
  let backoffAttempt: number = current?.backoff_attempt ?? 0;
  let lastError: string | null = current?.last_error ?? null;
  let reason: string | null = null;

  switch (event.type) {
    case "sync_success":
      retryAfterMs = null;
      backoffUntilMs = null;
      backoffAttempt = 0;
      lastError = null;
      reason = "sync succeeded";
      break;

    case "rate_limited": {
      retryAfterMs = event.retryAfter.getTime();
      // Without a stated reason an earlier error goes too: it is not why the connector waits now.
      lastError = event.reason === undefined ? null : truncate(event.reason);
      const why = event.reason === undefined ? "" : `: ${event.reason}`;
      reason = truncate(`rate_limited until ${event.retryAfter.toISOString()}${why}`);
      break;
    }

    case "unauthenticated": {
      const detail = event.credentialUnreadable;
      lastError = detail ?? "HTTP 401/403 — token expired or revoked";
      reason = `unauthenticated (${detail === undefined ? "401/403" : "credential unreadable"})`;
      break;
    }

    case "transient_error": {
      backoffAttempt = event.attempt;
      lastError = truncate(event.error);
      reason = truncate(`transient error (attempt ${String(event.attempt)}): ${event.error}`);
      const baseMs = 5_000;
      const maxBackoffMs = 3_600_000;
      const jitter = jitterBelowMs(500);
      const delay = Math.min(baseMs * 2 ** Math.max(0, event.attempt - 1), maxBackoffMs) + jitter;
      backoffUntilMs = event.retryAt?.getTime() ?? now + delay;
      break;
    }

    case "persistent_error":
      lastError = truncate(event.error);
      reason = truncate(`persistent error: ${event.error}`);
      backoffUntilMs = null;
      break;

    case "paused":
      // A pause with a stated reason (e.g. a sandbox that cannot confine an extension) is the
      // one place the owner learns WHY nothing is syncing, so it lands in `last_error` too.
      if (event.reason === undefined) {
        // No stated reason: drop any earlier error so a status never shows a stale one under a pause.
        lastError = null;
        reason = "connector paused";
      } else {
        lastError = truncate(event.reason);
        reason = truncate(`connector paused: ${event.reason}`);
      }
      break;

    case "resumed":
      backoffUntilMs = null;
      backoffAttempt = 0;
      lastError = null;
      reason = "connector resumed";
      break;

    case "reauthenticated":
      // Same clearing as `resumed` — a stale `unauthenticated` lastError beside a
      // healthy state is exactly the mixed signal this change exists to remove —
      // but its OWN reason: nothing was paused, so "connector resumed" would be false.
      backoffUntilMs = null;
      backoffAttempt = 0;
      lastError = null;
      reason = "credential re-verified";
      break;
  }

  return { state: to, retryAfterMs, backoffUntilMs, backoffAttempt, lastError, reason };
}
