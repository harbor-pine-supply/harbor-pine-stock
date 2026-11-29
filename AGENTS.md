# Rules for every agent working in harbor-pine-stock-advisor

These rules apply to every coding agent (Claude Code reads them through `CLAUDE.md`). Keep this file short and free of secrets, and review changes to it like code.

## Commands
- Full check: `node tools/harness/check.mjs`. It prints one line, PASS or FAIL. Run it before you say you're done.
- Start a work package: `node tools/harness/start.mjs <package>`. It needs a plan in `docs/plans/` first.
- Second-opinion review: `node tools/harness/review.mjs run`, then `node tools/harness/review.mjs check`.
- Is the harness healthy: `node tools/harness/doctor.mjs`. What's asked and what's enforced: `node tools/harness/audit.mjs`.
- The record of what the harness decided: `node tools/harness/ledger-cli.mjs verify`.
- GitHub's rules for pull requests into `main`: `node tools/harness/setup-branch-rules.mjs` shows what it would set. A person runs it with `--apply`; an agent needs a state note first.

## Rules
- Never commit to `main`. Work on a branch; a person reviews and merges the pull request.
- Plan before you change code: copy `docs/plans/TEMPLATE.md` to `docs/plans/YYYY-MM-DD-<package>.md` and fill in every section.
- Never read or print secret files (`.env`, keys, certificates). `.env.example` holds names only, never values.
- Never edit the harness: `harness.toml`, `.claude/`, `tools/harness/`, `.github/`, `CLAUDE.md`, `AGENTS.md`. Propose the change to a person instead.
- A command that changes something outside the repo (a cloud resource, a database, another service) needs a state note first. The harness says where to write it.
- Done means proven: a test or a check that would fail if the change were wrong.
- When the harness says a change needs a companion (a test with the code, say), add it. If it truly isn't needed, say why and ask a person to record it in the file the message names; never write that reason yourself.
- When something fails, say so and show the output. Don't run the same command again hoping for a different result.

## Where things go
- Plans: `docs/plans/` · Decisions: `docs/decisions/` · Handoffs: `docs/handoffs/` (dated names: `YYYY-MM-DD-<topic>.md`)
- Working notes: `.scratch/` (git ignores it)
- When several people or agents work at once: claim your area in `docs/COORDINATION.md` first.
