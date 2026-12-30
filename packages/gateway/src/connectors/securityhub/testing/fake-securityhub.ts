/**
 * A Security Hub that keeps findings per Region and answers the commands of the `aws` program the way AWS documents:
 * only the filters it knows, the newest change first, a page and a token. Test support.
 */
type Rec = Record<string, unknown>;
type Answer = { readonly ok: boolean; readonly text: string; readonly stderr?: string };

export const OWN_REGION = "eu-central-1";

type FakeRegion = {
  /** What every command in this Region is answered with on stderr. */
  refuse: string | null;
  readonly findings: Map<string, Rec>;
};

const rec = (v: unknown): Rec => (v ?? {}) as Rec;

const FIELDS: Readonly<Record<string, (f: Rec) => readonly unknown[]>> = {
  SeverityLabel: (f) => [rec(f["Severity"])["Label"]],
  ComplianceStatus: (f) => [rec(f["Compliance"])["Status"]],
  RecordState: (f) => [f["RecordState"]],
  WorkflowStatus: (f) => [rec(f["Workflow"])["Status"]],
  Type: (f) => f["Types"] as readonly unknown[],
};

function matches(f: Rec, filters: Rec): boolean {
  return Object.entries(filters).every(([field, rules]) => {
    const values = FIELDS[field]?.(f);
    if (values === undefined) throw new Error(`no such filter: ${field}`);
    return (rules as { Value: string; Comparison: string }[]).some(({ Value, Comparison }) =>
      values.some((v) =>
        Comparison === "PREFIX"
          ? String(v).startsWith(Value)
          : Comparison === "EQUALS" && v === Value,
      ),
    );
  });
}

export const refusal = (code: string, message = "no"): string =>
  `An error occurred (${code}) when calling the GetFindings operation: ${message}`;
export const NOT_SUBSCRIBED = refusal(
  "InvalidAccessException",
  "Account 123456789012 is not subscribed to AWS Security Hub",
);

export class FakeSecurityHub {
  readonly regions = new Map<string, FakeRegion>();
  readonly commands: string[][] = [];
  /** May answer a command in Security Hub's place. */
  instead: (args: readonly string[]) => Answer | undefined = () => undefined;
  profile = `${OWN_REGION}\n`;

  region(name: string): FakeRegion {
    const known = this.regions.get(name);
    if (known !== undefined) return known;
    const made: FakeRegion = { refuse: null, findings: new Map() };
    this.regions.set(name, made);
    return made;
  }

  put(region: string, ...findings: Rec[]): void {
    for (const f of findings) this.region(region).findings.set(JSON.stringify(f["Id"]), f);
  }

  remove(region: string, finding: Rec): void {
    this.region(region).findings.delete(JSON.stringify(finding["Id"]));
  }

  readonly run = (args: string[]): Promise<Answer> => {
    this.commands.push(args);
    return Promise.resolve(this.instead(args) ?? this.answer(args));
  };

  private answer(args: readonly string[]): Answer {
    if (args[0] === "configure") return { ok: this.profile !== "", text: this.profile };
    const option = (name: string): string | undefined => {
      const joined = args.find((a) => a.startsWith(`${name}=`));
      if (joined !== undefined) return joined.slice(name.length + 1);
      return args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    };
    const region = this.region(option("--region") ?? OWN_REGION);
    if (region.refuse !== null) return { ok: false, text: "", stderr: region.refuse };
    const request = JSON.parse(option("--cli-input-json") ?? "") as Rec;
    const found = [...region.findings.values()]
      .filter((f) => matches(f, rec(request["Filters"])))
      .sort((a, b) => String(b["UpdatedAt"]).localeCompare(String(a["UpdatedAt"])));
    const from = Number(Buffer.from(option("--starting-token") ?? "", "base64").toString() || 0);
    const to = from + Number(option("--max-items"));
    const next = found.length > to ? { NextToken: Buffer.from(String(to)).toString("base64") } : {};
    return { ok: true, text: JSON.stringify({ Findings: found.slice(from, to), ...next }) };
  }
}
