# I72 — the access review changes nothing in AWS, and says "unused" only when it is known

Part of [Nimbus Security Invariants](../SECURITY-INVARIANTS.md).

**Statement:**

- **(a)** The only AWS commands of the access review are five reads: `sts get-caller-identity`, `account list-regions`, `iam get-account-authorization-details`, `iam generate-service-last-accessed-details` and `iam get-service-last-accessed-details`. Nothing in AWS is changed.
- **(b)** One action entry of a policy is called unused only when all of this holds: the inventory was read to its last page and the use report was completed and read to its last page, both less than 48 hours old; every Region the account has switched on is one IAM records use in; Nimbus itself has seen the policy's document unchanged, and every one of its attachments, for `unused_days` (30 or more), with never more than 7 days between two inventories and no untracked Region on, and the report was asked for after those days were over; and the report lists the entry's service with no use in that time, or tracks that exact action with none. Whatever the report does not list is unknown, never unused.
- **(c)** Nothing is ever called unused in a policy held by a principal the owner ignores, by a service-linked or AWS-reserved role or by a group, in one used as a permissions boundary, or in one whose holders are not all known. Nor in a `Deny`, `NotAction` or `NotResource` statement, in an entry whose service is a pattern, or in one that covers `iam:PassRole`, which AWS does not track.
- **(d)** A principal or policy that holds a planted decoy (I69) is reported and left out whole, and a policy such a principal holds is never judged.
- **(e)** The brief (`nimbus access unused`) and the notification read the stored tables alone. The brief is served only to a `cli` or `ui` connection, to the session that asked, and no model is ever given it. The notification holds a count and a command, never a name.
- **(f)** `nimbus access draft` changes nothing in AWS either: it opens a pull request and never merges one. Its read (`github.access.read`) reaches `github_files_get` with exactly the input of one listed `[[access_review.terraform]]` entry, asks nobody, and writes an egress row first (I29). It writes only when the document in the repository is the live policy by its canonical hash, and the edited text, read again, is that document without exactly the chosen entries. The commit is refused before anyone is asked when the new branch is no longer at the commit the files were read at. The branch, the commit and the pull request are three existing HITL writes, each approved by a person on the connection that asked; an answer from `--yes`, a script, a delegate or a phone is a decline. No account id, ARN, user or role name is added to the repository; the policy's own name, which its file already holds, is shown without the account id. Only a `cli` or `ui` connection may call it, never over LAN, from the desktop's page or on a demo gateway.

**Why:** the review exists to take permissions away, and taking away one that is needed breaks production. AWS gives no date for an inline policy or for an attachment, so "not used in 30 days" says nothing about a grant made yesterday; only what Nimbus saw itself does. AWS's own ids are stored beside the names, because a role deleted and made again under its old name has a new history.

**Wired at:** `packages/gateway/src/access/aws-iam.ts` (the five commands and the Regions IAM tracks, and which values may become an argument), `packages/gateway/src/access/inventory.ts` (whole or an error; `withoutDecoys`), `packages/gateway/src/access/use-report.ts`, `packages/gateway/src/access/unused.ts` (`exclusionOf`, `reviewAccess`), `packages/gateway/src/access/store.ts` (the only writer; the dates), `packages/gateway/src/iam-policy/canonical.ts` (when two documents are the same), `packages/gateway/src/platform/assemble/access-boot.ts`, `packages/gateway/src/access/watch.ts` (the notification), `packages/gateway/src/ipc/agents-rpc/handlers-access-review.ts` (who the brief serves; it passes no synthesis runner).

**Static rule:** **D58** (see its section below).

**Anti-patterns:**

- Storing the pages of an inventory as they arrive: a role that was not read could be the one that uses the permission, or the one an `ignore` line protects.
- Reading a date that cannot be parsed, or a service that is missing, as "never used".
- Putting text of the AWS command's error into a gap or a log: it names accounts and people.
- Guessing at Terraform the reader does not know. A document that is not a literal is refused, and so is a file that could not be read whole: a second resource of that name could be in it.
- Drafting from the brief's `early` entries, or for a document that differs from the live one "only a little".

**Enforced by:** `packages/gateway/src/security-invariants/i72-access-review.test.ts` and, for clause (f), `packages/gateway/src/security-invariants/i72-access-draft.test.ts` with `packages/gateway/src/access/draft.test.ts` and `packages/gateway/src/access/terraform/draft-edit.test.ts`; with the table of rules in `packages/gateway/src/access/unused.test.ts` the failures of each read in `packages/gateway/src/access/sync.test.ts`, and clause (e) in `packages/gateway/src/ipc/agents-rpc.access-review.test.ts`, `packages/gateway/src/agents/_lib/access-review-brief.test.ts` and `packages/gateway/src/access/watch.test.ts`.

**Stated bounds:**

- **A draft proves the text, not the plan.** Nimbus does not run Terraform: state, modules and a second repository that manages the same policy are not seen, so the pull request asks for a look at `terraform plan`.
- **Not run against a real AWS account.** The answers' shapes were taken from the real AWS command (2.34) reading a local stand-in for IAM.
- **What AWS records.** Data events are not tracked by action, a denied attempt counts as use, and a job that runs once a quarter looks unused after 30 days.
- **A grant changed and changed back** between two inventories is not noticed, and neither is an untracked Region switched on and off again between two. After more than 7 days without one, every date starts again.
- **The tracked Regions are a list in the code.** While a Region AWS added later is on, nothing is called unused.
- **A named AWS profile** whose own file is changed in mid-run is not noticed; a credential stored in Nimbus in mid-run is used from the next run.
- **The `aws` command is the owner's** and runs unsandboxed with the stored credential, as in every AWS sync.

## D58 — the access review only reads AWS (Phase 12 Wave 4; tied to I72)

**Statement.** (`scripts/structure-audit/invariants/access-review.ts`, `checkAccessReview`; reported in `invariants/report-4.ts`.) Over non-test gateway source, comments stripped:

- **`access-aws-command`.** An `iam` command and the three IAM verbs are written only in `access/aws-iam.ts`, which names the five reads and no other `iam`, `sts` or `account` command. `sts get-caller-identity` is also in `connectors/aws-cost-explorer.ts`; `sts assume-role` belongs to D54.
- **`access-writer`.** The seven `access_*` tables are written only in `access/store.ts`.
- **`access-erase`.** `index/item-store.ts` calls `eraseAccessReviewForService` when it deletes a service's items, which both owner erasures do (D24 rule `service-erasure`).
- **`access-rules-pure`.** `access/unused.ts`, `access/read.ts`, `access/types.ts`, `access/watch.ts`, `access/draft-plan.ts`, `access/terraform/*.ts` and the brief (`agents/access-review.ts`, `agents/_lib/access-review-*.ts`, `agents/_lib/render/access-review.ts`) use no network or process primitive and import nothing from `connectors/`, `egress/`, `chatops/`, `federation/` or `share/`.
- **`access-pack`.** `config/pack-settable.ts` does not name `access_review`.
- **`access-draft`.** `buildAccessDraftHandle` appears only in `engine/access-draft-executor.ts` and `gateway-main.ts`, which hands it `humanOnlyConsent`; `ACCESS_READ_ACTION_TYPE` and its text only in `engine/access-read.ts` and `access/draft.ts`; `draftAccess` only there and in `ipc/access-rpc.ts`.

**Stated bounds.** A text scan: a command word or a table name put together at run time evades it. The I72 tests prove what the rules decide. `access/aws-iam.ts` is a rule anchor.
