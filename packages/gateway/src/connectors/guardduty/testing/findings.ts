/** Findings as GuardDuty's `get-findings` prints them, built from AWS's own description of the answer. */

type Rec = Record<string, unknown>;

export const DETECTOR = "12abc34d567e8fa901bc2d34e56789f0";
export const ACCOUNT = "123456789012";

/** Put together here, so that no scanner takes this file for a leak. */
export const ACCESS_KEY = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
export const SESSION_KEY = ["ASIA", "IOSFODNN7", "EXAMPL3"].join("");

export function findingId(n: number): string {
  return n.toString(16).padStart(32, "0");
}

export function findingArn(id: string, region = "eu-west-1", partition = "aws"): string {
  return `arn:${partition}:guardduty:${region}:${ACCOUNT}:detector/${DETECTOR}/finding/${id}`;
}

export type FindingOptions = {
  readonly id?: string;
  readonly region?: string;
  readonly partition?: string;
  readonly severity?: unknown;
  readonly archived?: boolean;
  readonly sample?: boolean;
  readonly title?: string;
  readonly updatedAt?: string;
  readonly lastSeen?: string | null;
  readonly resource?: Rec;
  readonly action?: Rec;
  readonly service?: Rec;
  readonly top?: Rec;
};

export function finding(o: FindingOptions = {}): Rec {
  const id = o.id ?? findingId(1);
  const updatedAt = o.updatedAt ?? "2026-12-30T08:00:00.000Z";
  return {
    AccountId: ACCOUNT,
    Arn: findingArn(id, o.region, o.partition),
    CreatedAt: "2026-12-30T06:00:00.000Z",
    Description: "A description that is not stored.",
    Id: id,
    Partition: o.partition ?? "aws",
    Region: "us-east-1",
    Resource: o.resource ?? {
      ResourceType: "Instance",
      InstanceDetails: { InstanceId: "i-0abc", Tags: [{ Key: "Service", Value: "payments" }] },
    },
    SchemaVersion: "2.0",
    Service: {
      Action: o.action ?? { ActionType: "NETWORK_CONNECTION", NetworkConnectionAction: {} },
      Archived: o.archived ?? false,
      Count: 7,
      DetectorId: DETECTOR,
      EventFirstSeen: "2026-12-30T05:00:00.000Z",
      EventLastSeen: o.lastSeen === undefined ? "2026-12-30T07:55:00.000Z" : o.lastSeen,
      ServiceName: "guardduty",
      ...(o.sample === true
        ? { AdditionalInfo: { Type: "default", Value: '{"threatName":"x","sample":true}' } }
        : {}),
      ...o.service,
    },
    Severity: o.severity ?? 8,
    Title: o.title ?? "The EC2 instance i-0abc is communicating with a known mining pool.",
    Type: "CryptoCurrency:EC2/BitcoinTool.B!DNS",
    UpdatedAt: updatedAt,
    ...o.top,
  };
}

export const remote = (IpAddressV4: string): Rec => ({ RemoteIpDetails: { IpAddressV4 } });

/** The key of a person who assumed a role: the part after the colon is the session's name. */
export function accessKeyResource(o: Rec = {}): Rec {
  return {
    ResourceType: "AccessKey",
    AccessKeyDetails: {
      AccessKeyId: SESSION_KEY,
      PrincipalId: "AROAEXAMPLEID:dana@example.com",
      UserName: "Admin",
      UserType: "AssumedRole",
      ...o,
    },
  };
}

export function attackSequence(): Rec {
  return finding({
    severity: 9,
    title: "Potential credential compromise of AssumedRole/Admin",
    resource: { ResourceType: "AttackSequence" },
    service: {
      Action: undefined,
      Detection: {
        Sequence: {
          Uid: "seq-1",
          Description: `Key ${ACCESS_KEY} was used`,
          Actors: [
            {
              Id: "actor-1",
              User: {
                Name: "Admin",
                Uid: "AROAEXAMPLEID:dana@example.com",
                CredentialUid: ACCESS_KEY,
              },
            },
          ],
          Resources: [
            {
              Uid: "arn:aws:s3:::invoices",
              Name: "invoices",
              ResourceType: "S3_BUCKET",
              Tags: [{ Key: "app", Value: "billing" }],
            },
          ],
          Endpoints: [
            { Id: "e1", Ip: "198.51.100.7" },
            { Id: "e2", Domain: "x.example" },
          ],
        },
      },
    },
  });
}
