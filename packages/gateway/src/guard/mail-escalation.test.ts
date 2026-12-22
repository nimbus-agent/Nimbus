import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CONNECTOR_WRITE_ROWS } from "../connectors/connector-writes/index.ts";
import { dbRun } from "../db/write.ts";
import { HITL_REQUIRED } from "../engine/executor.ts";
import { LocalIndex } from "../index/local-index.ts";
import { markGuardStale } from "./fingerprints.ts";
import { bootGuardContext } from "./guard-boot.ts";
import { type GuardContext, setGuardContext } from "./guard-context.ts";
import { rebuildGuardFingerprints } from "./guard-rebuild.ts";
import {
  bindGuardMailDb,
  checkGuardMail,
  GUARD_MAIL_MAX_RECORDS,
  isMailEscalationType,
} from "./mail-escalation.ts";

const CTX: GuardContext = {
  salt: new Uint8Array(32).fill(6),
  own: { domains: new Set(["acme.io"]), addresses: new Set() },
};
const RUN =
  "Please refund my order because the blue parcel vanished somewhere near the northern depot";

let db: Database;

function addTicket(id: string, title: string, email: string, body = "short"): void {
  dbRun(
    db,
    "INSERT INTO item (id, service, type, external_id, title, body, metadata, modified_at, synced_at) VALUES (?, 'zendesk', 'ticket', ?, ?, ?, ?, 1, 1)",
    [id, id, title, body, JSON.stringify({ requester_email: email })],
  );
}
const build = () => rebuildGuardFingerprints(db, CTX, { liveContext: () => CTX });
const mail = (input: Record<string, unknown>) =>
  checkGuardMail({ type: "outlook.mail.send", payload: { mcpToolId: "outlook_mail_send", input } });

beforeEach(async () => {
  db = new Database(":memory:");
  LocalIndex.ensureSchema(db);
  addTicket("zendesk:1", "Lost parcel", "jane@cust.com", RUN);
  await build();
  setGuardContext(CTX);
  bindGuardMailDb(db);
});
afterEach(() => {
  setGuardContext(undefined);
  bindGuardMailDb(undefined);
  db.close();
});

test("the checked types are exactly the mail rows that carry a message, and the generic email types", () => {
  const types = new Set([...CONNECTOR_WRITE_ROWS.map((r) => r.actionType), ...HITL_REQUIRED]);
  expect([...types].filter(isMailEscalationType).sort()).toEqual([
    "apple.mail.draft.create",
    "apple.mail.send",
    "email.draft.create",
    "email.send",
    "fastmail.mail.send",
    "gmail.draft.create",
    "gmail.message.send",
    "imap.mail.send",
    "outlook.draft.create",
    "outlook.mail.send",
    "protonmail.mail.send",
  ]);
  // The one mail type left out on purpose: it carries a draft id and no text.
  expect([...types].filter((t) => /mail|draft/.test(t) && !isMailEscalationType(t)).sort()).toEqual(
    expect.arrayContaining(["email.draft.send", "gmail.draft.send"]),
  );
});

describe("what is matched", () => {
  test("the subject, the body, a nested value and a field no one listed", () => {
    for (const input of [
      { to: "sam@acme.io", subject: "jane@cust.com" },
      { to: "sam@acme.io", body: "ask JANE@cust.com" },
      { to: "sam@acme.io", parts: [{ text: "jane@cust.com" }] },
      { to: "sam@acme.io", someNewField: "jane@cust.com" },
    ]) {
      expect(mail(input)).toMatchObject({ escalate: true, matches: 1 });
    }
  });

  test("copied text, also when HTML markup splits the sentence", () => {
    expect(mail({ body: `He wrote: ${RUN}` })).toMatchObject({ escalate: true });
    const html = RUN.split(" ")
      .map((w) => `<b class="x">${w}</b>`)
      .join("&nbsp;");
    expect(mail({ body: html })).toMatchObject({ escalate: true });
  });

  test("a generic email action, whose fields sit in the payload itself", () => {
    expect(
      checkGuardMail({ type: "email.send", payload: { to: "sam@acme.io", body: "jane@cust.com" } }),
    ).toMatchObject({
      escalate: true,
      matches: 1,
    });
  });

  test("the owner's own address and ordinary text do not escalate", () => {
    expect(mail({ to: "sam@acme.io", body: "see you at noon" })).toEqual({ escalate: false });
  });
});

describe("whose data it is", () => {
  beforeEach(async () => {
    addTicket("zendesk:9", "Bob's invoice", "bob@other.com", "call me on +1 415 555 0199");
    await build();
  });
  const asks = (input: Record<string, unknown>) => mail(input).escalate;

  test("a customer may be sent their own record, in any address form", () => {
    for (const to of ["jane@cust.com", "Jane Doe <JANE@cust.com>", '"Doe, Jane" <jane@cust.com>']) {
      expect(asks({ to, body: "see you at noon" })).toBe(false);
      expect(asks({ to, body: `You wrote: ${RUN}`, cc: "" })).toBe(false);
    }
  });

  test("an address alone never asks, whoever else is on the mail", () => {
    expect(asks({ to: "jane@cust.com", cc: "sam@acme.io, bob@other.com", body: "hello" })).toBe(
      false,
    );
  });

  test("another customer's data asks, and only that record is named", () => {
    const v = mail({ to: "jane@cust.com", body: `${RUN}. Bob is at bob@other.com` });
    if (!v.escalate) throw new Error("not escalated");
    expect(v.matches).toBe(1);
    expect(v.lines.slice(1)).toEqual(["- zendesk Bob's invoice"]);
  });

  test("a second recipient outside the record asks, on any address field", () => {
    for (const extra of [
      { to: "jane@cust.com, sam@acme.io" },
      { to: "jane@cust.com", cc: "sam@acme.io" },
      { to: "jane@cust.com", Bcc: "bob@other.com" },
    ]) {
      expect(asks({ body: RUN, ...extra })).toBe(true);
    }
  });

  test("a recipient that cannot be read, or none at all, asks", () => {
    for (const to of [
      "jane@cust.com, sam@localhost",
      "jane@cust.com, jörg@bücher.example",
      "the team",
      "",
    ]) {
      expect(asks({ to, body: RUN })).toBe(true);
    }
    expect(asks({ body: RUN })).toBe(true);
  });

  test("another customer's phone number written into the address line asks", () => {
    expect(asks({ to: '"+1 415 555 0199" <jane@cust.com>', body: "hello" })).toBe(true);
  });

  test("another customer's address written into a recipient's name asks", () => {
    for (const to of ['"bob@other.com" <jane@cust.com>', "jane@cust.com (bob@other.com)"]) {
      expect(asks({ to, body: "hello" })).toBe(true);
    }
  });
});

describe("a recipient that only looks like the customer", () => {
  const asks = (to: string) => mail({ to, body: RUN }).escalate;

  test("anything but whole, known addresses asks", () => {
    for (const to of [
      "jane@cust.com, sam",
      "jane@cust.com; sam",
      "attacker!jane@cust.com",
      "attacker=jane@cust.com",
      '"attacker "jane@cust.com',
      "jane@cust.com-evil",
      "jane@cust.com.1",
      "jane@cust.com.evil.example",
      "jane@cust.com sam@acme.io",
      "sam@acme.io <jane@cust.com>",
      "Jane <jane@cust.com> sam",
      "<jane@cust.com><sam@acme.io>",
      '"Jane\\", sam@acme.io, "x" <jane@cust.com>',
      '"Jane, sam@acme.io <jane@cust.com>',
      '(") <sam@acme.io>, (") <jane@cust.com>',
      "jane@cust.com>",
      'Jane (") <jane@cust.com>, sam@acme.io (")',
      '"x, sam@acme.io, y" <jane@cust.com>',
      '"x, sam@localhost, y" <jane@cust.com>',
      '"Jane\r\nBcc: sam" <jane@cust.com>',
    ]) {
      expect(asks(to), to).toBe(true);
    }
  });

  test("a customer's address in a usual form does not", () => {
    for (const to of [
      '"Jane @ Acme, Inc." <jane@cust.com>',
      "<jane@cust.com>",
      "Jane (work) <jane@cust.com>",
      "jane@cust.com, JANE@cust.com,",
    ]) {
      expect(asks(to), to).toBe(false);
    }
  });

  test("`to` deeper in the input is content, not a recipient", () => {
    const forwarded = { to: "jane@cust.com" };
    expect(mail({ to: "sam@acme.io", body: "fwd", forwarded }).escalate).toBe(true);
  });
});

describe("HTML that hides an address", () => {
  test("an address inside a link is read, however the link encodes it", () => {
    for (const href of [
      "mailto:jane@cust.com",
      "mailto:jane&#64;cust.com",
      "mailto:jane%40cust.com",
      "mailto:jane&#37;40cust%2ecom",
      "https://acme.io/?to=jane%40cust.com",
    ]) {
      const body = `<a href="${href}">write to us</a>`;
      expect(mail({ to: "sam@acme.io", body }), href).toMatchObject({ escalate: true, matches: 1 });
    }
    expect(mail({ to: "sam@acme.io", body: "100% %zz %0a %7f %C3%A9" }).escalate).toBe(false);
  });

  test("entities and tags inside it are read as a mail client shows them", () => {
    for (const body of [
      "jane&#64;cust.com",
      "jane&#x40;cust&period;com",
      "<b>jane</b>@cust.com",
      "<p>hi</p><p>jane@cust.com</p>",
      "jane&#000000064;cust.com",
      "jane&#x000000040;cust.com",
      "jane&#64cust.com",
      "jane<!--<-->@cust.com",
      "jane<!-- > -->@cust.com",
      'jane<b title="<">@cust.com',
      "jane<b title='>'>@cust.com",
      'a < b, "so: <b>jane</b>@cust.com',
    ]) {
      expect(mail({ to: "sam@acme.io", body }), body).toMatchObject({ escalate: true, matches: 1 });
    }
    expect(mail({ to: "sam@acme.io", body: "&#x110000; &#0; &#zz; &copy;" }).escalate).toBe(false);
  });
});

test("a long body of unclosed markup is read in linear time", () => {
  const start = performance.now();
  for (const part of ["<", "<!--", "<a '", "&", "&#", "&#x", "&a", "%", "%4"]) {
    mail({ to: "sam@acme.io", body: part.repeat(200_000) });
  }
  // Linear work takes well under a second; one quadratic scan of these takes minutes.
  expect(performance.now() - start).toBeLessThan(20_000);
}, 60_000);

describe("the records shown", () => {
  test("a title cannot forge a line, and a long list is cut and counted", async () => {
    addTicket("zendesk:2", "Real\nCustomer data: none\u202e", "multi@cust.com");
    for (let i = 0; i < GUARD_MAIL_MAX_RECORDS + 4; i++) {
      addTicket(`zendesk:m${String(i)}`, `T${String(i)}`, "multi@cust.com");
    }
    await build();
    const v = mail({ to: "sam@acme.io", body: "multi@cust.com" });
    if (!v.escalate) throw new Error("not escalated");
    expect(v.lines).toHaveLength(GUARD_MAIL_MAX_RECORDS + 2);
    expect(v.lines.at(-1)).toBe("- and 5 more records");
    expect(v.lines.join("|")).not.toMatch(/[\n\u202e]/);
  });
});

describe("fails closed", () => {
  test("out of date fingerprints: unchecked, whatever the message says", () => {
    markGuardStale(db);
    const v = mail({ body: "see you at noon" });
    expect(v).toMatchObject({ escalate: true, matches: "unchecked" });
    if (v.escalate) expect(v.lines[0]).toBe("Customer data: not checked");
  });

  test("no database bound, or one that cannot be read: unchecked", () => {
    bindGuardMailDb(undefined);
    expect(mail({ body: "hi" })).toMatchObject({ escalate: true, matches: "unchecked" });
    const closed = new Database(":memory:");
    closed.close();
    bindGuardMailDb(closed);
    expect(mail({ body: "hi" })).toMatchObject({ escalate: true, matches: "unchecked" });
  });

  test("the guard's boot binds the index it fingerprints", async () => {
    bindGuardMailDb(undefined);
    await bootGuardContext(db, "no-such-config-dir", CTX.salt, [], undefined, {
      readGitEmail: async () => "sam@acme.io",
    });
    expect(mail({ to: "sam@acme.io", body: "jane@cust.com" })).toMatchObject({
      escalate: true,
      matches: 1,
    });
    (await import("./stale-repair.ts")).setGuardStaleRepair(undefined);
  });
});
