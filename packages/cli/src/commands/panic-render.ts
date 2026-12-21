/**
 * The shapes `panic.plan` and `panic.run` answer with, mirrored from the gateway
 * (`packages/gateway/src/panic/panic-inventory.ts` `PanicInventory`, `panic-run.ts` `PanicResult`):
 * the CLI reaches the gateway over IPC only and never imports its code. Neither shape carries a
 * Vault value.
 *
 * Rendering picks known fields only (`projectPlan` / `projectRun`), for the human output and for
 * `--json` alike, so a field the gateway adds later is never printed until this file names it.
 */

export const PANIC_STEP_NAMES = [
  "lan_stop",
  "chatops_stop",
  "http_bearers",
  "delegations",
  "federation_grants",
  "lan_pairings",
  "identity_key",
  "signing_keys",
] as const;

export type PanicStepName = (typeof PANIC_STEP_NAMES)[number];

export type PanicRotationEntry = {
  source: string;
  service: string;
  credential: string;
  rotateAt: string;
};

export type PanicPeer = { peerId: string; name: string; fingerprint: string };

export type PanicInventory = {
  counts: Record<PanicStepName, number>;
  peers: PanicPeer[];
  policyAnchor: boolean;
  /** THIS machine's identity fingerprint as its peers see it; `null` when it has no identity yet. */
  selfFingerprint: string | null;
  rotation: PanicRotationEntry[];
};

export type PanicStepRow = {
  step: PanicStepName;
  outcome: "done" | "nothing_to_do" | "failed";
  count: number;
  error?: string;
};

export type PanicResult = {
  runId: string;
  steps: PanicStepRow[];
  counts: Record<PanicStepName, number>;
  peers: PanicPeer[];
  /** This machine's identity fingerprint from BEFORE the run: the key its peers still trust. */
  selfFingerprint: string | null;
  anyFailed: boolean;
  summaryAudited: boolean;
  restore: string[];
  rotation: PanicRotationEntry[];
  shareOldFingerprint?: string;
  notes: string[];
};

/** What each step closes, in the owner's words. */
const STEP_LABEL: Record<PanicStepName, string> = {
  lan_stop: "LAN listener",
  chatops_stop: "ChatOps",
  http_bearers: "HTTP bearer tokens",
  delegations: "approval delegations",
  federation_grants: "federated grants",
  lan_pairings: "LAN pairings",
  identity_key: "identity key",
  signing_keys: "signing keys",
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const rec = (v: unknown): Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

function projectCounts(v: unknown): Record<PanicStepName, number> {
  const r = rec(v);
  return Object.fromEntries(PANIC_STEP_NAMES.map((s) => [s, num(r[s])])) as Record<
    PanicStepName,
    number
  >;
}

const projectPeers = (v: unknown): PanicPeer[] =>
  list(v).map((p) => {
    const r = rec(p);
    return { peerId: str(r["peerId"]), name: str(r["name"]), fingerprint: str(r["fingerprint"]) };
  });

const projectRotation = (v: unknown): PanicRotationEntry[] =>
  list(v).map((e) => {
    const r = rec(e);
    return {
      source: str(r["source"]),
      service: str(r["service"]),
      credential: str(r["credential"]),
      rotateAt: str(r["rotateAt"]),
    };
  });

const projectText = (v: unknown): string[] => list(v).filter((s) => typeof s === "string");

export function projectPlan(v: unknown): PanicInventory {
  const r = rec(v);
  return {
    counts: projectCounts(r["counts"]),
    peers: projectPeers(r["peers"]),
    policyAnchor: r["policyAnchor"] === true,
    selfFingerprint: typeof r["selfFingerprint"] === "string" ? r["selfFingerprint"] : null,
    rotation: projectRotation(r["rotation"]),
  };
}

function projectStep(v: unknown): PanicStepRow {
  const r = rec(v);
  const outcome = r["outcome"];
  const row: PanicStepRow = {
    step: str(r["step"]) as PanicStepName,
    outcome: outcome === "done" || outcome === "nothing_to_do" ? outcome : "failed",
    count: num(r["count"]),
  };
  if (typeof r["error"] === "string") row.error = r["error"];
  return row;
}

export function projectRun(v: unknown): PanicResult {
  const r = rec(v);
  const out: PanicResult = {
    runId: str(r["runId"]),
    steps: list(r["steps"]).map(projectStep),
    counts: projectCounts(r["counts"]),
    peers: projectPeers(r["peers"]),
    selfFingerprint: typeof r["selfFingerprint"] === "string" ? r["selfFingerprint"] : null,
    // Anything but an explicit `false` reads as failed: the owner is never told "all done" by default.
    anyFailed: r["anyFailed"] !== false,
    summaryAudited: r["summaryAudited"] === true,
    restore: projectText(r["restore"]),
    rotation: projectRotation(r["rotation"]),
    notes: projectText(r["notes"]),
  };
  if (typeof r["shareOldFingerprint"] === "string") {
    out.shareOldFingerprint = r["shareOldFingerprint"];
  }
  return out;
}

function table(rows: readonly string[][]): string[] {
  const widths: number[] = [];
  for (const row of rows) {
    row.forEach((cell, i) => {
      widths[i] = Math.max(widths[i] ?? 0, cell.length);
    });
  }
  return rows.map(
    (row) =>
      `  ${row
        .map((cell, i) => (i === row.length - 1 ? cell : cell.padEnd(widths[i] ?? 0)))
        .join("  ")}`,
  );
}

function rotationSection(rotation: readonly PanicRotationEntry[]): string[] {
  const out = ["", "Rotate by hand (service, credential, where to rotate it):"];
  if (rotation.length === 0) return [...out, "  (no connector credentials are stored here)"];
  return [...out, ...table(rotation.map((e) => [e.service, e.credential, e.rotateAt]))];
}

function peerNotes(peers: readonly PanicPeer[]): string[] {
  if (peers.length === 0) return [];
  return [
    "On each of these machines, run `nimbus team revoke-peer <this machine>` (the name that machine knows this one by; an ambiguous name lists fingerprints to choose from):",
    ...peers.map((p) =>
      p.fingerprint === ""
        ? `  ${p.name} (no pairing left, grant only)`
        : `  ${p.name}  ${p.fingerprint}`,
    ),
  ];
}

function notesSection(lines: readonly string[]): string[] {
  if (lines.length === 0) return [];
  return ["", "Notes:", ...lines.map((l) => (l.startsWith("  ") ? l : `- ${l}`))];
}

const FREEZE_NOTE =
  "This machine is the org policy anchor: after a run, run `nimbus policy freeze` on every peer that pinned it.";

/** The card's own line: what another machine needs to stop trusting this one if it is lost. */
function selfLines(fp: string | null): string[] {
  if (fp === null) {
    return [
      "",
      "This machine has no federation identity yet: no peer can have paired with it, so there is nothing to revoke elsewhere.",
    ];
  }
  return [
    "",
    `This machine's fingerprint: ${fp}`,
    `  Keep it. If this machine is lost, run \`nimbus team revoke-peer ${fp}\` on each of your other machines.`,
  ];
}

/** The panic card: what a run would close, what to rotate by hand, and who to tell. No secrets. */
export function renderPlan(inv: PanicInventory): string {
  const lines = [
    "Nimbus panic card (nothing was changed)",
    ...selfLines(inv.selfFingerprint),
    "",
    "What `nimbus panic` would close:",
    ...table([
      ["STEP", "WHAT", "COUNT"],
      ...PANIC_STEP_NAMES.map((s) => [s, STEP_LABEL[s], String(inv.counts[s])]),
    ]),
    ...rotationSection(inv.rotation),
    "",
    "Restore:",
    "  After a run, `nimbus panic` prints how to restore each thing it closed.",
    ...notesSection([...peerNotes(inv.peers), ...(inv.policyAnchor ? [FREEZE_NOTE] : [])]),
  ];
  return `${lines.join("\n")}\n`;
}

/** The run's report: step table, rotation list, restore steps, then notes. */
export function renderRun(r: PanicResult): string {
  const notes = [...r.notes];
  if (r.shareOldFingerprint !== undefined) {
    notes.push(
      `Tell the people you share with: a share signed with key ${r.shareOldFingerprint} after now is not yours.`,
    );
  }
  if (r.selfFingerprint !== null) {
    notes.push(
      `This machine's old fingerprint (for \`nimbus team revoke-peer\` on your other machines): ${r.selfFingerprint}`,
    );
  }
  notes.push(...peerNotes(r.peers));
  if (!r.summaryAudited) notes.push("The summary audit row could not be written.");
  const lines = [
    `Nimbus panic run ${r.runId}${r.anyFailed ? " (SOME STEPS FAILED)" : ""}`,
    "",
    ...table([
      ["STEP", "WHAT", "OUTCOME", "COUNT", "ERROR"],
      ...r.steps.map((s) => [
        s.step,
        STEP_LABEL[s.step] ?? s.step,
        s.outcome,
        String(s.count),
        s.error ?? "",
      ]),
    ]),
    ...rotationSection(r.rotation),
    "",
    "Restore:",
    ...(r.restore.length === 0 ? ["  (nothing to restore)"] : r.restore.map((l) => `- ${l}`)),
    ...notesSection(notes),
  ];
  return `${lines.join("\n")}\n`;
}
