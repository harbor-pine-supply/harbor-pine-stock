---
name: handoff
description: Write a handoff note at the end of a session or work package, so the next session (a person or an agent) starts from what's true instead of from memory.
---

# Write a handoff note

1. Collect the facts first: `git status`, `git log --oneline -10`, the open pull request, and the last line of the full check (`node tools/harness/check.mjs`).
2. Copy `docs/handoffs/TEMPLATE.md` to `docs/handoffs/YYYY-MM-DD-<package>.md` (today's date).
3. Fill in every section from those facts. Name files, commands and pull requests exactly. Say what was proven and how; say what wasn't.
4. Under "Watch out for", record anything that failed and why, so nobody tries it again blind.
5. Keep it under one page. No secrets, keys or customer data.
6. Show the note to the person before it's committed. They read it, then you commit it on the work branch.

The session-start hook prints the newest note at the start of the next session.
