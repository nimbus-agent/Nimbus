/** What a why run is handed, and what its lanes take and return. */

import type { Database } from "bun:sqlite";
import type { NimbusFilesystemRootToml } from "../../config/filesystem-toml.ts";
import type { BlameLookup } from "../../security/blame-store.ts";
import type { BlameSpawn } from "../_lib/blame-on-demand.ts";
import type { GapNote, WhyChangeSubject, WhyItemSubject } from "../_lib/findings.ts";
import type { SynthesisRunner } from "../_lib/synthesis-llm.ts";
import type { WhyFinding, WhySubject } from "../_lib/why-types.ts";

export type WhyContext = {
  db: Database;
  roots: readonly NimbusFilesystemRootToml[];
  runner?: SynthesisRunner;
  notify: (method: string, params: unknown) => void;
  sessionId: string;
  spawn?: BlameSpawn;
};

export type LaneInput = {
  subject: WhySubject | null;
  blame: BlameLookup | null;
  /**
   * The pull request the lanes answer about, resolved ONCE by whichever entry
   * point ran: blame -> sha -> findPrForSha on the ref arm, the index resolver
   * on the prUrl arm. The lanes must not care which — that is what makes this
   * an entry point rather than a second code path.
   */
  pr: PrForSha | null;
  /**
   * The indexed item the lanes answer about, on the `item` arm only — null on
   * every other arm, and null on `item` when the item had no graph entity.
   */
  itemEntityId: string | null;
  /** Blame's author time on the ref arm, the item's or PR's own timestamp otherwise. */
  occurredAt: number | null;
  /**
   * Which entry point ran. `subAuthorship` and `subDownstream` are file/line
   * lanes by nature — they stay silent on `"change"` and `"item"` alike rather
   * than reporting a gap for the file subject neither question ever had.
   * Explicit, not inferred from `subject === null`: inference would also silence
   * the genuine ref-arm case where a ref legitimately fails to resolve, which
   * must keep its gap note.
   */
  arm: "ref" | "change" | "item";
};

export type SubAgentResult = {
  findings?: WhyFinding[];
  gap?: GapNote;
};

export interface WhyLaneResolution {
  readonly subject: WhySubject | null;
  readonly blame: BlameLookup | null;
  readonly pr: PrForSha | null;
  /** `undefined` on the ref arm (the field is omitted entirely); `null` when a change */
  /** was asked about and could not be named. The two are NOT interchangeable. */
  readonly changeSubject: WhyChangeSubject | null | undefined;
  /** The same three states as `changeSubject`, for the `itemUrl` arm. */
  readonly itemSubject: WhyItemSubject | null | undefined;
  /**
   * The `graph_entity.id` the item lanes traverse from, on the `item` arm only.
   *
   * Always null when `itemSubject` is null: the two are decided together, because
   * an indexed item with no graph entity is precisely the case the lanes cannot
   * answer, and a subject without an entity would promise otherwise.
   */
  readonly itemEntityId: string | null;
  readonly queryRef: string;
  readonly queryLine: number | null;
}

export type PrForSha = {
  entityId: string;
  number: number | null;
  title: string;
  url: string | null;
  // `number | null`, not `number`: findPrForSha's own row always has one (the
  // `item.modified_at` column is NOT NULL), but resolvePrSubject's
  // WhyChangeSubject — the prUrl arm's source for this field — types it
  // nullable across every connector, so PrForSha must accept both.
  modifiedAt: number | null;
};
