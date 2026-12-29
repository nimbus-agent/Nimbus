# Nimbus CLA

Contributions to Nimbus's public repos require a signed CLA — a one-time,
sign-by-comment step enforced by a required status check.

## Signing

On your first pull request the CLA bot comments asking you to sign. Reply with
exactly:

> I have read the CLA Document and I hereby sign the CLA

Your signature is recorded once and covers **all** Nimbus public repos.
Contributing on behalf of an employer? Your employer signs the
[Corporate CLA](./CCLA.md) and lists you in its Schedule A.

- [Individual CLA](./ICLA.md) · [Corporate CLA](./CCLA.md)

## Why a CLA (not a DCO)

The CLA grants a broad, relicensable license so the AGPL-3.0 core can be offered
under more than one license in future. See `docs/CONTRIBUTING.md` for the
MIT → AGPL one-way rule.

## Version-bump SOP (maintainers)

The CLA text version lives in `path-to-signatures` (`signatures/version1/...`).
To bump it (materially changed text → re-require signatures):

1. Update the CLA doc(s). **Source of truth:** the canonical drafts live in the
   Nimbus repo under `docs/cla/`; `.github/CLA/` is the *deployed* copy — edit
   `docs/cla/` and redeploy, don't diverge them.
2. In **one** coordinated change, bump `version1` → `version2` in the `cla.yml`
   of **every** gated repo, and in the template beside this file. The path stands
   there twice: `path-to-signatures` of the action, and `signatures` of the step
   that checks who wrote the commits.
3. `audit:cla-coverage` asserts the version matches across all of them — a partial
   bump goes red.

Never bump one repo at a time: a contributor would be blocked on a bumped repo
while allowed on a not-yet-bumped one.

## A new repository (maintainers)

1. Copy [`cla.yml`](./cla.yml) to its `.github/workflows/`. It is Nimbus's own workflow
   without the comments, and a test holds the two equal.
2. Give it access to the org secrets `CLA_BOT_CLIENT_ID` and `CLA_BOT_PRIVATE_KEY`. The app
   itself needs access to `.github` only, where the signatures are.
3. Make `cla` a required check in its ruleset.

`audit:cla-coverage` goes red for a public repository that has no such workflow, whose workflow checks
the commits' authors in another way than Nimbus's, or whose `main` can be merged into without the
check, unless `scripts/structure-audit/_org-repos.ts` names it with a reason.

## What the check asks for (maintainers)

The `cla` job has two steps. The first one, the pinned action, asks the authors it finds to sign and
records their answers. By itself it is not enough: it believes the author name written in a commit that
belongs to no GitHub account, reads only the first 100 commits, and never asks whether the account that
opened the pull request signed. The second step, our own
[`cla-authors`](https://github.com/nimbus-agent/.github/tree/main/actions/cla-authors), fails unless

- every commit carries an e-mail address of a GitHub account that has signed, and
- the account that opened the pull request has signed too.

Bots and the accounts under `exceptions` need no signature. The step leaves one comment that says what to
do, and changes it once the problem is solved.

## What the check does not see (maintainers)

- GitHub links a commit to an account by its e-mail address and never asks whether the address is the
  writer's own. So a person who signed can still write a commit in the name of another person who signed.
- Neither step looks at co-authors (`Co-authored-by:` lines).
- The first step reads only the first 30 comments of a pull request, so it does not find a signature
  further down.
- Two people who sign at the same moment can make one of the two runs fail. `recheck` repairs it.
