/** The fakes and the policy every chatops boot harness is built from. */

import type { PlannedAction } from "../../engine/types.ts";
import type { EnforcedPolicy } from "../../policy/policy-gate.ts";
import type { ChatopsChannelBinding } from "../../policy/types.ts";
import type { NimbusVault } from "../../vault/nimbus-vault.ts";
import type { ChatopsBootDeps } from "../chatops-boot.ts";
import type { ScimMatch } from "../identity-mapper.ts";
import type { SocketLike } from "../transport/slack-socket-adapter.ts";

/**
 * Minimal in-memory NimbusVault (mirrors `policy/anchor-keypair.test.ts`'s `FakeVault`). Only
 * `get`/`set` are exercised by `ensureChannelSalt`.
 */
export class FakeVault implements NimbusVault {
  private readonly store = new Map<string, string>();
  get(key: string): Promise<string | null> {
    return Promise.resolve(this.store.get(key) ?? null);
  }
  set(key: string, value: string): Promise<void> {
    this.store.set(key, value);
    return Promise.resolve();
  }
  delete(_key: string): Promise<void> {
    throw new Error("delete must not be called by this boot path");
  }
  listKeys(_prefix?: string): Promise<string[]> {
    throw new Error("listKeys must not be called by this boot path");
  }
}

export class FakeSocket implements SocketLike {
  private msgCb: ((raw: string) => void) | undefined;
  readonly sent: string[] = [];
  onMessage(cb: (raw: string) => void): void {
    this.msgCb = cb;
  }
  onClose(_cb: () => void): void {}
  send(raw: string): void {
    this.sent.push(raw);
  }
  close(): void {}
  emit(frame: unknown): void {
    this.msgCb?.(JSON.stringify(frame));
  }
}

export function enforcedWith(channels: Record<string, ChatopsChannelBinding>): EnforcedPolicy {
  return {
    retentionDays: 30,
    retentionMinDays: 0,
    hitlRequired: new Set<string>(),
    quorum: new Map(),
    capabilitiesDisabled: new Set(),
    chatops: {
      channels: new Map(Object.entries(channels)),
      ownership: new Map([
        ["payment-service", "alice@acme.com"],
        ["*", "oncall@acme.com"],
      ]),
    },
  };
}

/** The two people every harness's directory knows, keyed by email. */
export const BOB_AND_ALICE: Readonly<Record<string, ScimMatch>> = {
  "bob@acme.com": { externalId: "ext-bob", email: "bob@acme.com", active: true, issuer: "idp" },
  "alice@acme.com": {
    externalId: "ext-alice",
    email: "alice@acme.com",
    active: true,
    issuer: "idp",
  },
};

export type RecordedAudit = { actionType: string; hitlStatus: string; actionJson: string };

export function recordingAudit(into: RecordedAudit[]): ChatopsBootDeps["audit"] {
  return {
    recordAudit: (e) =>
      into.push({
        actionType: e.actionType,
        hitlStatus: e.hitlStatus,
        actionJson: e.actionJson,
      }),
  };
}

/** Records each dispatched action and answers as a connector that did the write. */
export function recordingDispatcher(
  into: PlannedAction[],
  onDispatch?: () => void,
): ChatopsBootDeps["dispatcher"] {
  return {
    dispatch: (action) => {
      onDispatch?.();
      into.push(action);
      return Promise.resolve({ rolledBack: true });
    },
  };
}
