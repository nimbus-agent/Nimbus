/** What the Okta part of the access review reads and stores (V125, I74). */
export const OKTA_ACCESS_SERVICE_ID = "okta_access";
export const DAY_MS = 86_400_000;

/** Where every sign-in passes through Okta. With any other mode one can go on without Okta seeing it. */
export const JUDGED_MODES: ReadonlySet<string> = new Set(["SAML_2_0", "SAML_1_1", "WS_FEDERATION"]);

export interface OktaApp {
  readonly appId: string;
  readonly label: string;
  readonly mode: string;
}

export interface OktaAssignment {
  readonly userId: string;
  /** The person's name in that application, which can differ from the Okta login. */
  readonly userName: string | null;
  /** `USER`: assigned directly. `GROUP`: through a group. */
  readonly scope: "USER" | "GROUP" | null;
  readonly status: string | null;
  readonly createdAt: number | null;
}

/** A sign-in to an application, already without its time of day. */
export interface OktaUse {
  readonly appId: string;
  readonly userId: string;
  /** Days since 1970 in UTC. */
  readonly day: number;
}

export interface StoredAssignment extends OktaAssignment {
  readonly firstSeenAt: number;
  readonly lastUsedOn: number | null;
}

export interface StoredOktaApp extends OktaApp {
  /** When its assignments were last read to the end. */
  readonly assignedAt: number | null;
  /** Why the last read of them failed, or null. */
  readonly gap: string | null;
  /** Its label or a name in it holds a planted decoy (I69): nothing of it is stored. */
  readonly heldBack: boolean;
  readonly noticedAt: number | null;
  readonly assignments: readonly StoredAssignment[];
}

export interface OktaAccessRun {
  readonly origin: string;
  /** Where the log goes on; the address of Okta's next page. */
  readonly logNext: string | null;
  /** Everything before it was read; null before the first pass. */
  readonly logReadTo: number | null;
  readonly coveredFrom: number | null;
  /** The day of the last sign-in to any application. */
  readonly ssoSeenOn: number | null;
  readonly logGap: string | null;
  readonly appsAt: number | null;
  readonly appsGap: string | null;
  /** Applications with another sign-on mode, which are not judged. */
  readonly otherApps: number;
  readonly noticeAt: number | null;
}

export interface OktaAccessState {
  readonly run: OktaAccessRun;
  readonly apps: readonly StoredOktaApp[];
}
