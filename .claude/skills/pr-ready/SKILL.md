---
name: pr-ready
description: Check a branch is ready for a pull request (full check, second-opinion review, harness health, a reviewable size) and fill in the pull request template with real output.
---

# Get a branch ready for a pull request

Run each step and keep its output. If a step fails, stop, say which, and fix it before going on.

1. **Commit first.** The review covers commits, so `git status` must show no uncommitted changes to tracked files.
2. **Full check:** `node tools/harness/check.mjs` must print `PASS`.
3. **Size:** `git diff --stat main...HEAD`. If the change is more than a person can review in about 30 minutes, or touches more than one area, say so and suggest how to split it.
4. **Review:** `node tools/harness/review.mjs run`, then `node tools/harness/review.mjs check`. For each finding, record a decision: fixed (with the test that proves it), or why not. A fix means a new commit, so run the review again.
5. **Harness health:** `node tools/harness/doctor.mjs` must report `0 to fix`.
6. **Fill in `.github/pull_request_template.md`:** paste the check line, the review check line, the table from `node tools/harness/audit.mjs`, and the last hash from `node tools/harness/ledger-cli.mjs verify`.
7. Open the pull request. A person reviews and merges it; never merge it yourself.
