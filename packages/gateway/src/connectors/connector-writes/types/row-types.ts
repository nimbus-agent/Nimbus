// What one row of the write table holds, with what its prompt, its before-state read, its bound
// prepare step and its typed confirm declare. Types only.

import type { DiffInputFile } from "../diff.ts";

/** `write` rows have a dispatch path (the credential-aware transport); `mesh` rows are refused by
 *  the I26 predicate and run only through the executor's mesh path behind the owner's HITL gate. */
export type ConnectorWriteTransport = "write" | "mesh";

/**
 * Which credential kind a write to `service` will use. Config-derived (never read from the
 * payload). Lives here, not in the executor, so the preview builder never imports the executor.
 */
export type PreviewCredentialResolver = ((
  service: string,
) => "personal" | "team" | PreviewCredentialInfo) & {
  /**
   * Optional async read the executor awaits BEFORE it builds a prompt, so the instance shown is the
   * one the write will run against (read fresh, never a snapshot). It throws when that credential's
   * instance cannot be established (present but invalid): the write is then refused, no prompt shown.
   */
  readonly refresh?: (service: string) => Promise<void>;
};

/**
 * The widened resolver result: the credential kind, plus the self-hosted INSTANCE host the
 * service's connector is connected to (today a GitHub Enterprise Server's `host[:port]`), which the
 * consent preview shows as an `Instance:` line. It rides inside the existing resolver so no
 * `ToolExecutor` constructor position moves (I53 pins them).
 */
export interface PreviewCredentialInfo {
  readonly credential: "personal" | "team";
  readonly instance?: string;
}

/** The migration wave the row was classified in. */
export type ConnectorWriteWave = 2 | 3 | 4;

export interface ConnectorWriteRow {
  readonly toolId: string;
  readonly actionType: string;
  readonly transport: ConnectorWriteTransport;
  readonly wave: ConnectorWriteWave;
  /** Set only for a tool that mutates while upstream registers it as a READ (invisible to the scanner). */
  readonly registeredAs?: "read";
  /** How the owner's consent prompt shows this write's input; absent = today's raw prompt. */
  readonly preview?: ConnectorWritePreviewTemplate;
  /**
   * Reads the target's current state for the typed preview (spec § 5.4), shown beside the new
   * values on the model door's prompt only. Set with {@link withBefore}. Since D1 sixty-eight rows
   * have one: the 28 Wave 4 rows of D1 (27 offered, plus the never-offered Bitbucket merge: the
   * merges, the branch delete and tag create, the Jenkins, GitHub Actions, CircleCI and GitLab
   * pipeline writes, the AWS Lambda, EC2 and ECS writes, the Argo CD, Flux, MLflow and Snowflake
   * writes and the three deletes; five of them carry a guard (a head sha, a resolved commit, a history id,
   * or the CircleCI branch-and-tag refusal), and the 40 from before it: the seven comment rows (B1), nine issue writes (B2),
   * five page writes (B3), the
   * Drive file create (B4a, its target folder), the Obsidian append (B4b, the note's end) and the
   * eight Wave 3 file, PR and incident writes (C1: Drive move, rename and trash, the OneDrive move,
   * the GitHub pull request close and the three PagerDuty incident writes) and the four C2 VCS rows
   * (the GitHub branch create, the pull request create and update, the GitLab merge request
   * update) and the five C3 flag and alert writes (the LaunchDarkly toggle and rollout, the
   * Flagsmith state set, the two Jira Operations alert writes); the Jira transition and the two
   * file moves take two reads, and thirteen rows carry a guard (the Linear update, the four
   * Notion/Confluence page updates and appends with the KB-child guard, the two C2 updates that
   * refuse an empty update, and the C3 LaunchDarkly rollout, which must name every variation).
   */
  readonly before?: BeforeStateReader;
  /**
   * What the owner types to approve this write (Phase 9.7 D0a, spec § 15.4): required on every
   * wave 4 row, on every door. Set with {@link withConfirm}; rendered by `renderConfirmText`.
   */
  readonly confirm?: ConfirmTemplate;
  /**
   * A bound write (Phase 9.7 D0b, I54): the gateway runs this row's PREPARE read at the gate and
   * injects the values it binds into the write's input; the caller never supplies them. Set with
   * {@link withBound}. Declared by the GitHub and GitLab multi-file commits (D1c), the Terraform
   * applies and destroy and the CloudFormation deploy (D2), and the Kubernetes manifest apply (D3a).
   */
  readonly bound?: BoundWrite;
  /**
   * D2: a fixed reason the gate refuses this write with on EVERY door, before any capture, prepare
   * or prompt (nothing is shown, nobody is asked, the connector is never called). Set with
   * {@link withRefusal}; found by action TYPE only (I3). The Pulumi apply carries one: saved update
   * plans are experimental, so there is nothing an apply could be bound to.
   */
  readonly refuse?: string;
  /**
   * Phase 10 IC5a (D-IC-4): whether the write can be undone through Nimbus. Declared in ONE table
   * (`reversibility.ts`, applied by `index.ts`), never inferred; a row with none is `unknown`. A
   * `reversible` declaration is accepted only when the row has a before reader whose `captures`
   * supply every value the inverse needs (`checkReversibilityTable`).
   */
  readonly reversibility?: ReversibilityDecl;
}

/** The label shown for a write's reversibility: the declared class, or `unknown` when none is declared. */
export type ReversibilityClass = "reversible" | "irreversible" | "unknown";

/**
 * A declared reversibility (D-IC-4). `reversible`: running `inverse` (a tool id of the row table) with
 * `invert(input, captured)` undoes the write; `fromBefore` names the captured keys `invert` reads and
 * `invert` returns `undefined` when this call changed nothing or cannot be undone from what was captured.
 * `irreversible`: the write cannot be undone through Nimbus; `reason` is shown to the owner.
 */
export type ReversibilityDecl =
  | {
      readonly class: "reversible";
      readonly inverse: string;
      readonly fromBefore: readonly string[];
      invert(
        input: Readonly<Record<string, unknown>>,
        captured: Readonly<Record<string, string>>,
      ): Record<string, unknown> | undefined;
    }
  | { readonly class: "irreversible"; readonly reason: string };

/**
 * The values an inverse needs from the target's state BEFORE the write (D3): a strict extraction from
 * the before reader's replies, separate from the display `select`. `pick` returns exactly `keys`, each a
 * non-empty string of at most 512 characters (the runner validates; anything else captures nothing).
 * The captured values are kept by the remediation executor for `nimbus incident undo` and are never shown
 * to the model, written to the prompt or recorded in the audit row.
 */
export interface BeforeCaptures {
  readonly keys: readonly string[];
  pick(
    reply: unknown,
    picked: Readonly<Record<string, unknown>>,
    alsoReply: unknown,
  ): Readonly<Record<string, string>>;
}

/**
 * The type-to-confirm target of a row: `{field}` placeholders over the write input's required,
 * non-secret fields (`{field:tail8}` for the last 8 characters of an opaque id), rendered after
 * the service name. The confirm text is `<service>/<rendered>`.
 */
export interface ConfirmTemplate {
  readonly template: string;
  /**
   * An alternative template used when the named OPTIONAL input field is absent, for a tool whose
   * effect changes with it (Snowflake's tag set removes the tag when `value` is omitted): the
   * confirm text must name the effect that will run. Its placeholders obey the same rules as
   * the main template's.
   */
  readonly whenUnset?: { readonly field: string; readonly template: string };
  /**
   * D3a: the `{target}` placeholder is not an input field but a value the gateway DERIVES from its own
   * parse of the input (`k8sConfirmTarget`). Only the bound Kubernetes apply may declare it.
   */
  readonly derive?: "k8s-target";
}

/**
 * One value a bound write takes from its prepare reply. `field` is a key of the write tool's input
 * that is never owner-visible input and never caller input: the gateway injects it.
 */
export interface BoundField {
  readonly field: string;
  /** The value from the prepare reply, or `undefined` when the reply does not carry it (refuses). */
  from(reply: unknown): string | undefined;
}

/** The prepare read of a bound write: a PREPARE tool of the row's own connector (`prepare-tools.ts`). */
export interface PrepareRead {
  /** The bare MCP tool id, a member of `PREPARE_TOOL_IDS`. */
  readonly tool: string;
  /** The write-input keys the read depends on; each must be a key the preview template names. */
  readonly argKeys: readonly string[];
  /** The read's input from those keys, or `undefined` when they cannot name a target. */
  args(input: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined;
  /** The labelled prepared facts shown to the owner (a plan summary, a digest). */
  select(reply: unknown): readonly BeforeStateField[];
  /** One timer covers the whole prepare step. */
  readonly budgetMs: number;
  /** The caller's write input, serialised, may not exceed this many characters. */
  readonly maxInputBytes: number;
  /** The prepare reply, serialised, may not exceed this many characters. */
  readonly maxReplyBytes: number;
  /**
   * A PURE input check run last in `boundInputRefusal`, before any read or prompt: a fixed-text
   * reason to refuse the write, or `undefined`. It must never echo input; a throw refuses (fail
   * closed). The commit rows use it for the file count, the path rules and the content cap.
   */
  inputRefusal?(input: Readonly<Record<string, unknown>>): string | undefined;
  /**
   * Set on a row whose preview has a `diff` field: how the gateway renders the change the write
   * will make as a unified diff. See {@link PrepareDiff}.
   */
  readonly diff?: PrepareDiff;
  /**
   * D2: a closed tag naming the GATEWAY-side settler that fixes the plan's identity after the
   * prepare reply (a Terraform plan file moved, hashed and rendered by the gateway; a CloudFormation
   * change set cross-checked against the input). Its values REPLACE the ones `binds` read from the
   * reply. A tag, never code: the settler is looked up by this exact key at run time.
   */
  readonly settle?: PrepareSettle;
  /** The prepare tool a Terraform settler calls to render the saved plan (`terraform show -json`). */
  readonly settleTool?: string;
  /**
   * D2: run the preflight phase (consent-channel capability, confirm renderability, approved
   * workdir or cloud, or D3a: approved context and namespace) BEFORE the prepare child exists.
   * `"iac"` for the Terraform and CloudFormation rows, `"kubernetes"` for the Kubernetes apply.
   */
  readonly preflight?: "iac" | "kubernetes";
}

/** The settlers a prepare read may name (D2). Closed: a row cannot name code. */
export type PrepareSettle = "iac-terraform" | "iac-cfn" | "k8s-manifest";

/**
 * How a bound write's change is shown in full (D1c, D42(g)). `files` pairs the caller's input (the
 * AFTER side, byte for byte what the connector writes) with the prepare reply's BEFORE side; it
 * returns `undefined` when the reply cannot be paired exactly (a missing, extra or duplicate entry,
 * an existing file with no old text), which refuses the write. Nothing else the reply says about
 * the change is read. `files` receives the pick of the write input over the prepare `argKeys`.
 */
export interface PrepareDiff {
  files(
    picked: Readonly<Record<string, unknown>>,
    reply: unknown,
  ): readonly DiffInputFile[] | undefined;
  /** The summed UTF-8 length of the BEFORE sides may not exceed this. */
  readonly maxOldBytes: number;
  /** The rendered, sanitised diff text may not exceed this many UTF-8 bytes. */
  readonly maxDiffBytes: number;
}

export interface BoundWrite {
  readonly prepare: PrepareRead;
  readonly binds: readonly BoundField[];
}

export interface BeforeStateField {
  readonly label: string;
  readonly value: string;
}

/** Why a before-state could not be shown. A closed set: error text never reaches the prompt. */
export type BeforeStateUnavailableReason =
  "timeout" | "failed" | "not configured" | "policy requires approval";

/**
 * The current state shown beside a write's new values on the model door's prompt. `fields` are
 * sanitised and at most {@link BEFORE_STATE_MAX_FIELDS}; `notShown` counts the rest (present only
 * when some were dropped).
 */
export type ConnectorWriteBeforeState =
  | {
      readonly status: "ok";
      readonly fields: readonly BeforeStateField[];
      readonly notShown?: number;
      /** A reader's `pin`, for the executor alone: taken off before anything is shown. */
      readonly pin?: string;
    }
  | { readonly status: "unavailable"; readonly reason: BeforeStateUnavailableReason };

/**
 * One READ of a before-state reader: a READ tool of the row's own connector (never a write id;
 * `connectors/connector-writes/before-reader.ts` validates it), called with `args` built from the
 * write input's `argKeys` only (the runner hands `args` nothing else).
 */
export interface BeforeStateRead {
  /** The bare MCP tool id of a read on the same connector, e.g. `jira_issue_get`. */
  readonly tool: string;
  /**
   * The write-input keys the read or the selection depends on; each must be a key the preview
   * template names.
   */
  readonly argKeys: readonly string[];
  /** The read's input from those keys, or `undefined` when they cannot name a target. */
  args(input: Readonly<Record<string, unknown>>): Record<string, unknown> | undefined;
}

/** The `[tribal]` knowledge-base destinations (`config/nimbus-toml.ts` `NimbusTribalToml`). */
export interface TribalKbConfig {
  /**
   * `true` when the `[tribal]` configuration could not be read (a layer exists but is unreadable):
   * the loader then falls back to defaults that name no destination, which must NOT read as "no
   * KB configured". Every consumer refuses a KB-capable write while this is set (fail closed).
   * Absent otherwise; an ABSENT configuration is `undefined`, never this.
   */
  readonly unreadable?: true;
  readonly notion?: { readonly databaseId: string };
  readonly confluence?: { readonly spaceKey: string; readonly parentPageId: string };
}

/**
 * What a guard may read besides the write's input and the replies (B3, R11): a frozen snapshot of
 * the gateway config, taken ONCE per `read()` (the runner's `guardContext` accessor, deep-copied
 * and frozen), so `appliesTo` and `allows` see the same values. A guard receives `undefined` when
 * the config could not be read (no accessor, a throw, a non-object): it must then fail closed.
 */
export interface BeforeGuardContext {
  readonly kb: TribalKbConfig | undefined;
}

/**
 * A before-state guard (B2a): when `appliesTo` holds for the write's input, the runner REFUSES the
 * write before the owner's prompt unless every read succeeded and `allows` returns exactly `true`.
 * Fail closed: a throw, a failed, slow, unlisted or policy-refused read, or anything but `true`
 * refuses. `reason` is a fixed, non-empty text with no `{placeholder}`; it is what the model and
 * the write's audit row get. Both functions get the same {@link BeforeGuardContext} snapshot
 * (`undefined`: the config could not be read).
 */
export interface BeforeStateGuard {
  readonly reason: string;
  /**
   * Reads the union pick of the write's input and the context only (never a reply); anything but
   * `false` applies.
   */
  appliesTo(
    picked: Readonly<Record<string, unknown>>,
    ctx: BeforeGuardContext | undefined,
  ): boolean;
  allows(
    reply: unknown,
    picked: Readonly<Record<string, unknown>>,
    alsoReply: unknown,
    ctx: BeforeGuardContext | undefined,
  ): boolean;
}

/**
 * How a write row reads its target's current state: one READ (the fields of
 * {@link BeforeStateRead}), optionally a second one (`also`, run after the first, under the same
 * budget), and a `select` that turns the replies into labelled values. `picked` is the frozen,
 * null-prototype pick of the write input over the union of both reads' `argKeys`; `alsoReply` is
 * `undefined` exactly when `also` is absent. The replies never reach the model or the write's
 * audit row; only the selected, sanitised values reach the owner's prompt.
 */
export interface BeforeStateReader extends BeforeStateRead {
  /** A second read of the same connector; at most two reads, by type. */
  readonly also?: BeforeStateRead;
  /** Refuses the write before the prompt unless the reads prove it allowed (B2a). */
  readonly guard?: BeforeStateGuard;
  /** IC5a: the machine values an inverse needs (see {@link BeforeCaptures}); absent on almost every row. */
  readonly captures?: BeforeCaptures;
  /** The labelled current values from the replies. */
  select(
    reply: unknown,
    picked: Readonly<Record<string, unknown>>,
    alsoReply: unknown,
  ): readonly BeforeStateField[];
  /**
   * What the write must still find after the owner's answer. A reader with one makes its reads
   * mandatory: the write is refused unless they succeed before the prompt, and again after the
   * answer with the same result (`engine/pinned-state.ts`).
   */
  pin?(reply: unknown, picked: Readonly<Record<string, unknown>>, alsoReply: unknown): string;
  /**
   * The write's whole-number input field that carries the pin, for a service that compares it as it
   * writes. The gateway fills it in after the approval instead of reading again; a caller that
   * brings it is refused, and no door offers it.
   */
  readonly pinAs?: string;
}

/** `diff`: the change a bound write will make, rendered by the gateway (D1c); at most one per row. */
export type PreviewFieldKind = "text" | "markdown" | "list" | "secret" | "diff";

export interface PreviewFieldTemplate {
  readonly key: string;
  readonly label: string;
  readonly kind: PreviewFieldKind;
  /** Text shown when the input omits the key (its real default), instead of `(not set)`. */
  readonly whenUnset?: string;
}

export interface ConnectorWritePreviewTemplate {
  /** `{key}` placeholders over top-level input keys, e.g. "{namespace}/{name}". */
  readonly target: string;
  readonly summary: string;
  readonly fields: readonly PreviewFieldTemplate[];
}

/** One dispatchable connector write: its HITL action.type, its MCP tool id, and its service id.
 *  Derived from the `write`-transport rows (`CONNECTOR_WRITES` in `connector-write-registry.ts`). */
export interface ConnectorWrite {
  readonly actionType: string;
  readonly toolId: string;
  readonly service: string;
}
