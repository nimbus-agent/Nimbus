/**
 * The eight steps of `nimbus panic` (spec § Step order), built over narrow deps so the run is
 * testable against real stores and an in-memory Vault. Each step's `count` uses the same definition
 * as `buildPanicInventory` for that step, so the panic card and the run agree for the same state.
 *
 * A step never throws for an absent thing: no LAN server, no ChatOps, an empty store or an absent
 * Vault key is `nothing_to_do`. Notes and restore lines name keys and commands, never a value.
 */
import { CLIP_TOKENS_VAULT_KEY, revokeClipToken } from "../clips/clip-token-store.ts";
import type { PairingWindowController } from "../clips/pairing-window.ts";
import type { DelegationStore } from "../engine/delegation-store.ts";
import type { NamespaceStore } from "../federation/namespace-store.ts";
import { IDENTITY_SCIM_BEARER_KEY } from "../identity/identity-vault.ts";
import type { LocalIndex } from "../index/local-index.ts";
import { HTTP_API_DEPLOYMENT_TOKEN_VAULT_KEY } from "../ipc/http-auth.ts";
import type { PolicyGate } from "../policy/policy-gate.ts";
import type { PolicyStore } from "../policy/policy-store.ts";
import type { TeamVaultStore } from "../teamvault/team-vault-store.ts";
import { rotateToolgenKeypair } from "../toolgen/toolgen-keypair.ts";
import type { NimbusVault } from "../vault/nimbus-vault.ts";
import { PANIC_HTTP_BEARER_KEYS } from "./panic-inventory.ts";
import {
  rotateChatopsSalt,
  rotateIdentityKey,
  rotateSigningKeys,
  type SigningKeyDeps,
} from "./panic-keys.ts";
import type { PanicLatch } from "./panic-latch.ts";
import { IDENTITY_STILL_LIVE_NOTE, type PanicStep, type PanicStepOutput } from "./panic-run.ts";
import { PANIC_STEP_ORDER, type PanicStepName } from "./panic-types.ts";

/** A running service panic stops (the LAN listener, ChatOps). `running` is read before `stop`. */
export interface PanicService {
  running(): boolean;
  stop(): Promise<void> | void;
}

export interface PanicStepsDeps {
  readonly vault: NimbusVault;
  /** The one gateway latch: tripped before the LAN listener and ChatOps are stopped. */
  readonly latch: PanicLatch;
  /** Absent when the gateway has no LAN server. */
  readonly lan?: PanicService;
  /** mDNS discovery: stopped with the LAN listener so it cannot keep advertising. */
  readonly discovery?: { stop(): Promise<void> | void };
  /** Absent when ChatOps is not configured. */
  readonly chatops?: PanicService;
  /** The web-clipper pairing window (I30): shut by `http_bearers`. Absent: no clip surface. */
  readonly clipPairing?: Pick<PairingWindowController, "cancel">;
  readonly delegations: Pick<DelegationStore, "revokeAll">;
  readonly grants: Pick<NamespaceStore, "revokeAll">;
  readonly teamVaultGrants: Pick<TeamVaultStore, "revokeAll">;
  readonly lanPeers: Pick<LocalIndex, "removeAllLanPeers">;
  readonly policy: { readonly store: PolicyStore; readonly gate: PolicyGate };
  readonly now: () => number;
  /** Test seam, passed to `rotateSigningKeys`. */
  readonly rotate?: SigningKeyDeps["rotate"];
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const RESTART_LAN =
  "Restart the gateway to start the LAN listener again: it stays off until this gateway process ends.";
const RESTART_CHATOPS =
  "Rotate the ChatOps bot credentials (their Team-Vault entries are in the rotation list), then restart the gateway to start ChatOps again.";
const RESTART_IDENTITY = "Restart the gateway: the new identity key is used from the next start.";
// The panic latch ends with the process: a restart starts ChatOps again from nimbus.toml, on the
// same bot credentials, so with ChatOps configured a bare "restart" would be the wrong advice.
const RESTART_IDENTITY_CHATOPS =
  "Before you restart the gateway, rotate the ChatOps bot credentials at Slack or Teams (or disable [chatops] in nimbus.toml): a restart starts ChatOps again on the same credentials. The new identity key is used from the next start.";
const IDENTITY_NEXT_START = "the new identity key is used from the next gateway start";

/** What each deleted bearer means for the owner. */
const BEARER_RESTORE: Readonly<Record<string, string>> = {
  [HTTP_API_DEPLOYMENT_TOKEN_VAULT_KEY]:
    "Set a new HTTP write token with `nimbus vault set http_api.deployment_token` (the admin console and metrics routes use it too).",
  [CLIP_TOKENS_VAULT_KEY]:
    "Re-pair the web clipper and re-mint each agent token with `nimbus clip pair`.",
  [IDENTITY_SCIM_BEARER_KEY]:
    "Set a new SCIM bearer with `nimbus scim set-token` and give it to your identity provider.",
};

function outcomeOf(count: number, errors: readonly string[], extra: Partial<PanicStepOutput> = {}) {
  const base: PanicStepOutput =
    errors.length > 0
      ? { outcome: "failed", count, error: errors.join("; ") }
      : { outcome: count > 0 ? "done" : "nothing_to_do", count };
  return { ...base, ...extra };
}

/** Runs `fn`, recording a failure as `<what>: <message>` instead of throwing. */
async function attempt(errors: string[], what: string, fn: () => unknown): Promise<void> {
  try {
    await fn();
  } catch (e) {
    errors.push(`${what}: ${errText(e)}`);
  }
}

/** Stops `svc` (whatever `running` says: stop is idempotent); counts 1 when it was running. */
async function stopService(
  svc: PanicService | undefined,
  what: string,
  errors: string[],
): Promise<number> {
  if (svc === undefined) return 0;
  const wasRunning = svc.running();
  await attempt(errors, what, () => svc.stop());
  return wasRunning ? 1 : 0;
}

/** Step 1: latch, then stop the LAN listener (its live sessions with it) and mDNS discovery. */
async function lanStop(deps: PanicStepsDeps): Promise<PanicStepOutput> {
  deps.latch.trip();
  const errors: string[] = [];
  const count = await stopService(deps.lan, "LAN listener", errors);
  const discovery = deps.discovery;
  if (discovery !== undefined) await attempt(errors, "mDNS discovery", () => discovery.stop());
  // A listener that could not be stopped may still answer: nothing may say that it stays off.
  const stopped = count > 0 && deps.lan?.running() !== true;
  return outcomeOf(count, errors, stopped ? { restore: [RESTART_LAN] } : {});
}

/**
 * Step 2: latch, stop ChatOps, rotate its channel salt. `count` is the service only, as the
 * inventory counts it. A salt-only rotation (ChatOps not running, a salt stored) is `done` with
 * count 0, and its note in `result.notes` says the salt rotated.
 */
async function chatopsStop(deps: PanicStepsDeps): Promise<PanicStepOutput> {
  deps.latch.trip();
  const errors: string[] = [];
  const count = await stopService(deps.chatops, "ChatOps", errors);
  const salt = await rotateChatopsSalt(deps.vault);
  if (salt.outcome === "failed") errors.push(salt.error ?? "ChatOps salt: failed");
  const saltRotated = salt.outcome === "done";
  const out = outcomeOf(count, errors, {
    ...(saltRotated ? { notes: ["the ChatOps channel salt was rotated"] } : {}),
    ...(count > 0 ? { restore: [RESTART_CHATOPS] } : {}),
  });
  return out.outcome === "nothing_to_do" && saltRotated ? { ...out, outcome: "done" } : out;
}

/**
 * Step 3: every HTTP bearer. A key is deleted only when present (absent is never a failed delete);
 * the clip store goes through `revokeClipToken("*")` and counts its tokens, as the inventory does.
 */
async function httpBearers(deps: PanicStepsDeps): Promise<PanicStepOutput> {
  const { vault } = deps;
  const errors: string[] = [];
  const restore: string[] = [];
  let count = 0;
  // I30: a pairing window open now would mint a new clip token after the store is emptied.
  if (deps.clipPairing !== undefined) {
    const pairing = deps.clipPairing;
    await attempt(errors, "clip pairing window", () => pairing.cancel());
  }
  for (const key of PANIC_HTTP_BEARER_KEYS) {
    await attempt(errors, key, async () => {
      let n = 0;
      if (key === CLIP_TOKENS_VAULT_KEY) n = await revokeClipToken(vault, "*");
      else if ((await vault.get(key)) !== null) {
        await vault.delete(key);
        n = 1;
      }
      count += n;
      const line = BEARER_RESTORE[key];
      if (n > 0 && line !== undefined) restore.push(line);
    });
  }
  return outcomeOf(count, errors, { restore });
}

function storeStep(
  run: () => number,
  what: string,
  restore: string,
): () => Promise<PanicStepOutput> {
  return async () => {
    try {
      const count = run();
      return outcomeOf(count, [], count > 0 ? { restore: [restore] } : {});
    } catch (e) {
      return { outcome: "failed", count: 0, error: `${what}: ${errText(e)}` };
    }
  };
}

/**
 * Step 5: every namespace grant AND every team-vault grant (both let a peer act through this
 * gateway). Each store is revoked independently, so one failing never leaves the other open.
 */
function federationGrants(deps: PanicStepsDeps): PanicStepOutput {
  let count = 0;
  const errors: string[] = [];
  const restore: string[] = [];
  try {
    const n = deps.grants.revokeAll(deps.now()).count;
    count += n;
    if (n > 0) {
      restore.push("Re-grant namespaces to the peers you still trust, once they are re-paired.");
    }
  } catch (e) {
    errors.push(`federation grants: ${errText(e)}`);
  }
  try {
    const n = deps.teamVaultGrants.revokeAll(deps.now());
    count += n;
    if (n > 0) {
      restore.push(
        "Re-grant team-vault tools to the peers you still trust with `nimbus team vault grant`.",
      );
    }
  } catch (e) {
    errors.push(`team-vault grants: ${errText(e)}`);
  }
  return outcomeOf(count, errors, { restore });
}

/** Step 7: always rotates; `failed` with the note when step 1 failed (the old key may be live). */
async function identityKey(
  deps: PanicStepsDeps,
  prior: ReadonlyMap<PanicStepName, { outcome: string }>,
): Promise<PanicStepOutput> {
  const r = await rotateIdentityKey(deps.vault);
  // ANY lan_stop failure fires the note, a discovery-only failure with the listener stopped
  // included, by design: the run cannot prove the listener released the old key (spec step 7).
  if (prior.get("lan_stop")?.outcome === "failed") {
    const error =
      r.error === undefined ? IDENTITY_STILL_LIVE_NOTE : `${r.error}; ${IDENTITY_STILL_LIVE_NOTE}`;
    return { outcome: "failed", count: r.count, error, notes: [IDENTITY_STILL_LIVE_NOTE] };
  }
  if (r.outcome !== "done") return r;
  const restart = deps.chatops === undefined ? RESTART_IDENTITY : RESTART_IDENTITY_CHATOPS;
  return { ...r, notes: [IDENTITY_NEXT_START], restore: [restart] };
}

/**
 * Step 8: the share, generated-tool and policy-anchor pairs. The anchor pair is reported (counted,
 * noted, a restore line) only when this machine governed itself (`anchorReported`).
 */
async function signingKeys(deps: PanicStepsDeps): Promise<PanicStepOutput> {
  let toolgenRotated = false;
  const toolgen = deps.rotate?.toolgen ?? rotateToolgenKeypair;
  const { anchorReported, ...r } = await rotateSigningKeys(deps.vault, {
    store: deps.policy.store,
    gate: deps.policy.gate,
    nowMs: deps.now(),
    rotate: {
      ...deps.rotate,
      toolgen: async (vault) => {
        toolgenRotated = await toolgen(vault);
        return toolgenRotated;
      },
    },
  });
  const notes: string[] = [];
  const restore: string[] = [];
  if (r.shareOldFingerprint !== undefined) {
    notes.push(
      `the share key was rotated: shares signed with the old key (fingerprint ${r.shareOldFingerprint}) after this panic are not yours; tell their recipients`,
    );
  }
  if (toolgenRotated) {
    restore.push(
      "Re-approve each saved generated tool you still want: none runs until you do (`nimbus tool list` shows them disabled).",
    );
  }
  if (anchorReported) {
    notes.push("the policy anchor keypair was rotated");
    restore.push(
      "On each peer that pinned this machine as its policy anchor, run `nimbus policy freeze`: those peers still trust the old anchor key.",
    );
  }
  return { ...r, notes, restore };
}

/** The eight steps, in `PANIC_STEP_ORDER`. */
export function buildPanicSteps(deps: PanicStepsDeps): PanicStep[] {
  const now = () => deps.now();
  const byName: Record<PanicStepName, PanicStep["run"]> = {
    lan_stop: () => lanStop(deps),
    chatops_stop: () => chatopsStop(deps),
    http_bearers: () => httpBearers(deps),
    delegations: storeStep(
      () => deps.delegations.revokeAll(now()),
      "delegations",
      "Re-create the delegations you still want with `nimbus team delegate`.",
    ),
    federation_grants: () => Promise.resolve(federationGrants(deps)),
    lan_pairings: storeStep(
      () => deps.lanPeers.removeAllLanPeers(),
      "LAN pairings",
      "Re-pair each peer you still trust: `nimbus lan open` here, `nimbus team pair` on the peer.",
    ),
    identity_key: (prior) => identityKey(deps, prior),
    signing_keys: () => signingKeys(deps),
  };
  return PANIC_STEP_ORDER.map((name) => ({ name, run: byName[name] }));
}
