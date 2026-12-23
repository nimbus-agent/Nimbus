/** What the access review reads from AWS and stores (V123). */
export const ACCESS_SERVICE_ID = "aws_access";

export type PrincipalKind = "user" | "role" | "group";

export interface Principal {
  readonly arn: string;
  /** AWS's own id: another one under the same name is another principal. */
  readonly awsId: string;
  readonly kind: PrincipalKind;
  readonly name: string;
}

/** One action entry of an `Allow` statement that names actions. */
export interface PolicyEntry {
  /** Position of the statement in the document, from 0. */
  readonly statement: number;
  readonly entry: string;
  readonly notResource: boolean;
  readonly hasCondition: boolean;
}

export interface Policy {
  /** The ARN of a managed policy; an inline one has none, so its holder's ARN, `#` and its name. */
  readonly key: string;
  readonly awsId: string;
  readonly kind: "managed" | "inline";
  readonly name: string;
  /** Null when the document could not be read. */
  readonly documentHash: string | null;
  readonly defaultVersion: string | null;
  /** How many users and roles have it as their permissions boundary. */
  readonly boundaryUses: number;
  /** AWS counts another number of holders than it listed, or one of them was not stored. */
  readonly holdersUnclear: boolean;
  /** ARNs of the users, roles and groups that have it. */
  readonly holders: readonly string[];
  readonly entries: readonly PolicyEntry[];
}

export interface Inventory {
  readonly principals: readonly Principal[];
  readonly policies: readonly Policy[];
  /** Regions the account has switched on and IAM records no use in. */
  readonly untrackedRegions: readonly string[];
}

/** What IAM recorded about one service, or one action of it, for one report subject. */
export interface UseRow {
  /** Lower case, as every action entry is compared. */
  readonly service: string;
  /** Empty for the service as a whole. */
  readonly action: string;
  readonly lastUsedAt: number | null;
}

export interface AccessRun {
  readonly account: string;
  readonly lastAttemptAt: number;
  /** When the last complete inventory was read. */
  readonly inventoryAt: number | null;
  readonly inventoryGap: string | null;
  readonly reportsGap: string | null;
  /** Principals and policies left out because they hold a planted decoy (I69). */
  readonly heldBack: number;
  /** As in `Inventory`, of the last complete one. */
  readonly untrackedRegions: readonly string[];
  /** When the owner was last told of newly unused permissions. */
  readonly noticeAt: number | null;
}

export interface StoredPolicy extends Policy {
  readonly hashSince: number;
  /** When Nimbus first saw the youngest of its attachments. */
  readonly newestHolderSince: number | null;
  /** When a notification first covered it. */
  readonly noticedAt: number | null;
}

export interface SubjectState {
  readonly arn: string;
  readonly lastAttemptAt: number | null;
  readonly reportAt: number | null;
  readonly gap: string | null;
}

export interface AccessState {
  readonly run: AccessRun;
  readonly principals: readonly Principal[];
  readonly policies: readonly StoredPolicy[];
  readonly subjects: ReadonlyMap<string, SubjectState>;
  readonly uses: ReadonlyMap<string, readonly UseRow[]>;
}

/** The part of an inline policy's key before its last `#` (a path may hold one, a name may not), or a managed policy's ARN: whose use counts for it. */
export function reportSubjectOf(policy: Pick<Policy, "key" | "kind">): string {
  return policy.kind === "managed" ? policy.key : policy.key.slice(0, policy.key.lastIndexOf("#"));
}
