import { describe, expect, test } from "bun:test";
import { WAVE4_BEFORE_REFUSAL } from "../../engine/before-state.ts";
import { mcp, readThrough, selectOf } from "./testing/d1-templates.test-helpers.ts";

// ---- group B -----------------------------------------------------------------------------------

describe("D1 group B selectors (AWS)", () => {
  const FN = {
    FunctionName: "charge-card",
    Runtime: "nodejs20.x",
    Handler: "index.handler",
    MemorySize: 256,
    Timeout: 30,
    LastModified: "2026-10-01T10:00:00.000+0000",
    Description: "Charges a card",
  };

  test("Lambda: the function picked out of the first page by name", () => {
    const reply = { Functions: [{ FunctionName: "other" }, FN] };
    const expected = {
      Function: "charge-card",
      Runtime: "nodejs20.x",
      Handler: "index.handler",
      Memory: "256 MB",
      Timeout: "30 s",
      "Last modified": "2026-10-01T10:00:00.000+0000",
      Description: "Charges a card",
    };
    expect(selectOf("aws_lambda_invoke", mcp(reply), { functionName: "charge-card" })).toEqual(
      expected,
    );
    expect(selectOf("aws_lambda_invoke", reply, { functionName: "charge-card" })).toEqual(expected);
  });

  test("Lambda: a function not in the list, a missing name and a reply with no Functions all throw", () => {
    const reply = { Functions: [FN] };
    expect(() => selectOf("aws_lambda_invoke", reply, { functionName: "nope" })).toThrow();
    expect(() => selectOf("aws_lambda_invoke", reply, {})).toThrow();
    expect(() => selectOf("aws_lambda_invoke", {}, { functionName: "charge-card" })).toThrow();
  });

  const INSTANCE = {
    instanceId: "i-0a1b2c3d",
    state: "running",
    instanceType: "t3.micro",
    launchTime: "2026-10-01T10:00:00.000Z",
    tags: [{ key: "env", value: "prod" }, { key: "owner" }],
    iamProfileArn: "arn:aws:iam::1:instance-profile/web",
  };

  test("EC2: state, type, launch time, tags and instance profile; stopping a stopped instance says so (and starting a running one)", () => {
    expect(selectOf("aws_ec2_instance_stop", INSTANCE)).toEqual({
      Instance: "i-0a1b2c3d",
      State: "running",
      Type: "t3.micro",
      Launched: "2026-10-01T10:00:00.000Z",
      Tags: "env=prod, owner=",
      "IAM profile": "arn:aws:iam::1:instance-profile/web",
    });
    expect(
      selectOf("aws_ec2_instance_stop", mcp({ ...INSTANCE, state: "stopped", tags: [] })),
    ).toMatchObject({
      State: "stopped: it is already stopped, so stopping it does nothing",
      Tags: "(none)",
    });
    expect(selectOf("aws_ec2_instance_start", INSTANCE)["State"]).toBe(
      "running: it is already running, so starting it does nothing",
    );
    expect(
      selectOf("aws_ec2_instance_start", { instanceId: "i-1", state: "stopped" })["State"],
    ).toBe("stopped");
    expect(Object.hasOwn(selectOf("aws_ec2_instance_start", { instanceId: "i-1" }), "Tags")).toBe(
      false,
    );
  });

  const ECS = {
    serviceName: "web",
    status: "ACTIVE",
    desiredCount: 3,
    runningCount: 2,
    taskDefinition: "arn:aws:ecs:eu-west-1:1:task-definition/web:11",
    launchType: "FARGATE",
  };

  test("ECS: the service as it runs now, with the task definition beside the new one", () => {
    expect(selectOf("aws_ecs_service_update", ECS, { taskDefinition: "web:12" })).toEqual({
      Service: "web",
      Status: "ACTIVE",
      "Desired count": "3",
      "Running count": "2",
      "Task definition": "arn:aws:ecs:eu-west-1:1:task-definition/web:11 -> web:12",
      "Launch type": "FARGATE",
    });
    expect(selectOf("aws_ecs_service_update", mcp(ECS), {})["Task definition"]).toBe(
      "arn:aws:ecs:eu-west-1:1:task-definition/web:11",
    );
    expect(
      Object.hasOwn(
        selectOf("aws_ecs_service_update", { serviceName: "web" }, {}),
        "Task definition",
      ),
    ).toBe(false);
  });

  test("an AWS read the connector reports as not found refuses the write (Wave 4 fail closed)", async () => {
    for (const [id, input] of [
      ["aws_ecs_service_update", { cluster: "prod", service: "web", taskDefinition: "web:12" }],
      ["aws_ec2_instance_stop", { instanceIds: "i-0a1b2c3d" }],
      ["aws_lambda_invoke", { functionName: "nope" }],
    ] as const) {
      const failed = await readThrough(id, input, () => {
        throw new Error("service not found");
      });
      expect(failed.out, id).toEqual({ status: "refused", reason: WAVE4_BEFORE_REFUSAL });
    }
  });
});

// ---- group D -----------------------------------------------------------------------------------

describe("D1 group D selectors (OneDrive, Outlook, iCloud deletes)", () => {
  test("OneDrive: a folder says it deletes everything inside; a file shows its size; a shared item says so", () => {
    const folder = {
      name: "Reports",
      folder: { childCount: 12 },
      size: 123456,
      parentReference: { path: "/drive/root:" },
      shared: { scope: "users" },
      lastModifiedDateTime: "2026-10-01T10:00:00Z",
    };
    expect(selectOf("onedrive_item_delete", folder)).toEqual({
      Name: "Reports",
      Type: "folder with 12 items: deleting it deletes everything inside",
      Size: "123456 bytes",
      Parent: "/drive/root:",
      Shared: "yes: others can open it",
      Modified: "2026-10-01T10:00:00Z",
    });
    expect(
      selectOf(
        "onedrive_item_delete",
        mcp({ name: "a.txt", file: {}, parentReference: { id: "p1" } }),
      ),
    ).toEqual({
      Name: "a.txt",
      Type: "file",
      Parent: "p1",
      Shared: "no",
    });
    expect(selectOf("onedrive_item_delete", { name: "x", folder: {} })["Type"]).toBe(
      "folder: deleting it deletes everything inside",
    );
    expect(selectOf("onedrive_item_delete", { name: "x" })["Type"]).toBe("item");
  });

  const EVENT = {
    subject: "Standup",
    start: { dateTime: "2026-11-10T09:00:00.0000000", timeZone: "UTC" },
    end: { dateTime: "2026-11-10T09:15:00.0000000", timeZone: "UTC" },
    organizer: { emailAddress: { address: "me@x.com", name: "Me" } },
    isOrganizer: true,
    attendees: [{ emailAddress: { address: "a@x.com" } }, { emailAddress: { address: "b@x.com" } }],
    isCancelled: false,
  };

  test("Outlook: subject, start and end with their time zone, organizer, attendees, cancelled", () => {
    const expected = {
      Subject: "Standup",
      Start: "2026-11-10T09:00:00.0000000 (UTC)",
      End: "2026-11-10T09:15:00.0000000 (UTC)",
      Organizer: "me@x.com",
      "Is organizer": "yes",
      Attendees: "2: a@x.com, b@x.com",
      Cancelled: "no",
    };
    expect(selectOf("outlook_calendar_delete", EVENT)).toEqual(expected);
    expect(selectOf("outlook_calendar_delete", mcp(EVENT))).toEqual(expected);
    const sparse = selectOf("outlook_calendar_delete", {
      subject: "S",
      start: { dateTime: "d" },
      organizer: { emailAddress: { name: "Me" } },
      attendees: [],
    });
    expect(sparse).toEqual({ Subject: "S", Start: "d", Organizer: "Me", Attendees: "(none)" });
    expect(
      selectOf("outlook_calendar_delete", { subject: "S", attendees: [{ emailAddress: {} }] })[
        "Attendees"
      ],
    ).toBe("1: (unreadable)");
  });

  const ICLOUD = {
    href: "/123/calendars/home/ev1.ics",
    uid: "u1",
    summary: "Dentist",
    start: "20261110T090000Z",
    end: "20261110T100000Z",
    allDay: false,
    location: null,
    organizer: null,
    status: null,
    attendees: ["a@x.com"],
    rrule: null,
    notes: "",
    calendar: "Home",
    etag: "e1",
  };

  test("iCloud: summary, times, calendar, attendees, location; a recurring event says it deletes the whole series", () => {
    expect(selectOf("apple_calendar_event_delete", ICLOUD)).toEqual({
      Summary: "Dentist",
      Start: "20261110T090000Z",
      End: "20261110T100000Z",
      Calendar: "Home",
      Attendees: "1: a@x.com",
    });
    const recurring = selectOf(
      "apple_calendar_event_delete",
      mcp({
        ...ICLOUD,
        rrule: "FREQ=WEEKLY",
        summary: null,
        attendees: [],
        location: "Clinic",
        organizer: "me@x.com",
      }),
    );
    expect(recurring["Summary"]).toBe("(no title)");
    expect(recurring["Recurrence"]).toBe("RECURRING: this deletes the whole series (FREQ=WEEKLY)");
    expect(recurring["Attendees"]).toBe("(none)");
    expect(recurring["Location"]).toBe("Clinic");
    expect(recurring["Organizer"]).toBe("me@x.com");
  });
});
