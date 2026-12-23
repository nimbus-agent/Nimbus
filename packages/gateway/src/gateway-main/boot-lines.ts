/** What the gateway says at boot about a degraded sandbox and about embeddings. */

import type { EmbeddingReadiness } from "../embedding/embedding-readiness.ts";
import { scrubbedPino } from "../platform/gateway-log-file.ts";
import type { SandboxRunner } from "../platform/sandbox/sandbox-runner.ts";

export function emitSandboxPostureBannerIfDegraded(runner: SandboxRunner): void {
  if (runner.isFullyActive()) return;
  const reason = runner.degradedReason() ?? "unknown";
  const logger = scrubbedPino({ name: "sandbox-startup" });
  logger.warn(
    {
      platform: runner.platform,
      reason,
      affected: "extensions declaring permissions.network",
      docs: "docs/sandbox.md#platform-asymmetry",
    },
    runner.networkRefused?.() === true
      ? "sandbox: a child that declares network will be refused"
      : "sandbox: degraded posture — per-host network filtering is not enforced",
  );
  if (process.stderr.isTTY === true) {
    process.stderr.write(
      `\n` +
        `! Nimbus sandbox is in DEGRADED mode (${runner.platform}):\n` +
        `    ${reason}\n` +
        `    See: docs/sandbox.md#platform-asymmetry\n` +
        `\n`,
    );
  }
}

/**
 * The clause that follows the state name: a reassurance while the model is still warming,
 * otherwise the reason the state is what it is (when there is one).
 */
function embeddingBindDetail(readiness: EmbeddingReadiness): string {
  if (readiness.state === "warming") {
    return " — semantic search activates when it finishes; everything else is available now";
  }
  return readiness.reason === null ? "" : ` (${readiness.reason})`;
}

/** One line, at bind time, naming the embedding state the gateway started serving in. */
export function logEmbeddingStateAtBind(readiness: EmbeddingReadiness): void {
  process.stdout.write(
    `[gateway] embeddings: ${readiness.state}${embeddingBindDetail(readiness)}\n`,
  );
}
