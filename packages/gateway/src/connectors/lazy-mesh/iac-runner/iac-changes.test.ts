import { expect, test } from "bun:test";
import { IAC_CHANGE_NAMES } from "../../connector-writes/iac-change-names.ts";
import { CONNECTOR_WRITE_ROWS } from "../../connector-writes/index.ts";
import { IAC_TOOL_PROFILE, KUBE_TOOL_PROFILE } from "../iac-runner.ts";
import { IacRunningChanges } from "./iac-changes.ts";

test("the names cover every write the runner executes but the init and the clean-up", () => {
  const routed = new Set([...Object.keys(IAC_TOOL_PROFILE), ...Object.keys(KUBE_TOOL_PROFILE)]);
  const writes = CONNECTOR_WRITE_ROWS.map((r) => r.toolId).filter((id) => routed.has(id));
  // The init writes local files and can be run again; the discard is the gateway's own clean-up.
  const noChange = ["iac_terraform_init", "iac_cloudformation_changeset_discard"];
  expect(writes).toEqual(expect.arrayContaining(noChange));
  expect(Object.keys(IAC_CHANGE_NAMES).sort()).toEqual(
    writes.filter((id) => !noChange.includes(id)).sort(),
  );
  // The names go to a terminal, and the CLI refuses to print a long one.
  for (const name of Object.values(IAC_CHANGE_NAMES)) expect(name).toMatch(/^[A-Za-z -]{1,40}$/);
});

test("an entry ends when nothing holds it any more, whatever ends first", () => {
  const changes = new IacRunningChanges();
  const a = changes.begin("iac_terraform_destroy");
  changes.hold(a); // its process
  changes.release(a); // the call is over
  expect(changes.list().map((c) => c.what)).toEqual(["Terraform destroy"]);
  changes.release(a); // the process is gone
  changes.release(a); // once too often changes nothing
  expect(changes.list()).toEqual([]);
  // A tool that changes nothing has no entry, and holding "nothing" is allowed.
  const none = changes.begin("iac_terraform_plan");
  expect(none).toBeUndefined();
  changes.hold(none);
  changes.release(none);
  expect(changes.list()).toEqual([]);
});
