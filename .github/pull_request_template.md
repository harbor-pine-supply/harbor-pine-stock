## What and why
<!-- One or two sentences. Link the plan: docs/plans/YYYY-MM-DD-<package>.md -->

## How it was verified
<!-- Paste the lines, not a summary. -->
- Full check (`node tools/harness/check.mjs`):
- Review (`node tools/harness/review.mjs check`):

## What the harness enforces here
<!-- Paste the table from `node tools/harness/audit.mjs`. -->

## Ledger
<!-- The last hash from `node tools/harness/ledger-cli.mjs verify`. A copy outside the repo means the record can't be rewritten quietly. -->

## Checklist
- [ ] One work package, on its own branch, from a plan with criteria that can fail
- [ ] Every "done when" criterion is proven by a test or a check
- [ ] Review findings each have a decision (fixed, or why not)
- [ ] No secrets, keys or customer data in the change
- [ ] A person merges this pull request
