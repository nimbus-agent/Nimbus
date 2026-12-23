/** One security event of an identity provider (I72): the whole of what is kept of it. */
export interface IdentityEvent {
  readonly uuid: string;
  readonly published: number;
  readonly eventType: string;
  readonly result: string | null;
  readonly reason: string | null;
  readonly severity: string | null;
  readonly actorId: string | null;
  readonly actorType: string | null;
  readonly actorLogin: string | null;
  readonly ip: string | null;
  readonly country: string | null;
  readonly asOrg: string | null;
  readonly isProxy: boolean | null;
  readonly threatSuspected: boolean;
  readonly targetIds: readonly string[];
  readonly targetTypes: readonly string[];
}

export const IDENTITY_EVENT_SERVICE_ID = "okta";
export const IDENTITY_EVENT_KEEP_MS = 90 * 86_400_000;
