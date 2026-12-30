/**
 * A GuardDuty that keeps findings per Region, archives and deletes them, and answers the commands of the `aws` program
 * the way AWS documents. Test support.
 */
import { DETECTOR } from "./findings.ts";

type Rec = Record<string, unknown>;
type Answer = { readonly ok: boolean; readonly text: string; readonly stderr?: string };

export type FakeRegion = {
  detector: string | null;
  /** An AWS error code every command in this Region is answered with. */
  refuse: string | null;
  readonly findings: Map<string, Rec>;
};

export const OWN_REGION = "eu-central-1";

const serviceOf = (f: Rec): Rec => f["Service"] as Rec;

function matches(f: Rec, criterion: Rec): boolean {
  return Object.entries(criterion).every(([field, raw]) => {
    const rule = raw as { Equals?: readonly string[]; GreaterThanOrEqual?: number };
    if (field === "id") return rule.Equals?.includes(String(f["Id"])) === true;
    if (field === "service.archived") {
      return rule.Equals?.includes(String(serviceOf(f)["Archived"])) === true;
    }
    if (field === "updatedAt") {
      return Date.parse(String(f["UpdatedAt"])) >= (rule.GreaterThanOrEqual ?? Number.NaN);
    }
    throw new Error(`no such criterion: ${field}`);
  });
}

export class FakeGuardduty {
  readonly regions = new Map<string, FakeRegion>();
  /** Every command, as its arguments. */
  readonly commands: string[][] = [];
  /** May answer a command in GuardDuty's place. */
  instead: (args: readonly string[]) => Answer | undefined = () => undefined;
  profile = `${OWN_REGION}\n`;

  region(name: string): FakeRegion {
    const known = this.regions.get(name);
    if (known !== undefined) return known;
    const made: FakeRegion = { detector: DETECTOR, refuse: null, findings: new Map() };
    this.regions.set(name, made);
    return made;
  }

  put(region: string, ...findings: Rec[]): void {
    for (const f of findings) this.region(region).findings.set(String(f["Id"]), f);
  }

  /** `updatedAt` null leaves the time of the last change as it was. */
  archive(region: string, id: string, updatedAt: string | null, archived = true): void {
    const f = this.region(region).findings.get(id);
    if (f === undefined) throw new Error(`no finding ${id}`);
    this.put(region, {
      ...f,
      ...(updatedAt === null ? {} : { UpdatedAt: updatedAt }),
      Service: { ...serviceOf(f), Archived: archived },
    });
  }

  /** The commands of one kind, such as `list-findings`. */
  asked(command: string): readonly string[][] {
    return this.commands.filter((c) => c[1] === command);
  }

  readonly run = (args: string[]): Promise<Answer> => {
    this.commands.push(args);
    return Promise.resolve(this.instead(args) ?? this.answer(args));
  };

  private answer(args: readonly string[]): Answer {
    const json = (v: unknown): Answer => ({ ok: true, text: JSON.stringify(v) });
    if (args[0] === "configure") return { ok: this.profile !== "", text: this.profile };
    const option = (name: string): string | undefined =>
      args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    const region = this.region(option("--region") ?? OWN_REGION);
    if (region.refuse !== null) {
      return {
        ok: false,
        text: "",
        stderr: `An error occurred (${region.refuse}) when calling an operation`,
      };
    }
    if (args[1] === "list-detectors") {
      return json({ DetectorIds: region.detector === null ? [] : [region.detector] });
    }
    const request = JSON.parse(option("--cli-input-json") ?? "") as Rec;
    if (request["DetectorId"] !== region.detector) {
      return { ok: false, text: "", stderr: "An error occurred (BadRequestException) when" };
    }
    if (args[1] === "get-findings") {
      const ids = request["FindingIds"] as readonly string[];
      if (ids.length > 50) throw new Error("GuardDuty takes at most 50 ids");
      return json({ Findings: ids.flatMap((id) => region.findings.get(id) ?? []) });
    }
    const { Criterion } = request["FindingCriteria"] as { Criterion: Rec };
    const found = [...region.findings.values()].filter((f) => matches(f, Criterion));
    if (request["SortCriteria"] !== undefined) {
      found.sort((a, b) => Number(b["Severity"]) - Number(a["Severity"]));
    }
    const max = Number(option("--max-items"));
    return json({
      FindingIds: found.slice(0, max).map((f) => f["Id"]),
      ...(found.length > max ? { NextToken: btoa('{"boto_truncate": 1}') } : {}),
    });
  }
}
