---
name: change-with-rules
description: Make a change to code that follows written business rules (prices, discounts, limits, permissions, dates, rounding). Reads the rules file first, writes boundary tests before the change, and stops to ask when a rule is unclear. Copy this skill and point it at your own rules file.
---

# Change code that follows business rules

**Point this at your rules.** Replace `docs/rules/RULES.md` below with the file that holds the rules for this area (one file per area is easiest, such as `docs/rules/pricing.md`), and rename the skill to match (for example `pricing-change`). Until you do, this skill stops at step 1.

1. **Read the rules file:** `docs/rules/RULES.md`. If it doesn't exist, stop and say so; don't guess the rules from the code.
2. **Name the rules that apply.** Quote each one that this change touches, with its line in the rules file.
3. **Ask before you guess.** If a rule is unclear, two rules disagree, or the request conflicts with a rule, stop and ask one question that settles it. Write the answer into the rules file (as a pull request change a person reviews), not only into the code.
4. **Tests first, at the edges.** For each rule that applies, write tests for the boundaries: just below, at and just above every limit; zero and empty; the largest real value; and the rounding (money in whole cents, never floating point). Run them and see them fail for the right reason.
5. **Make the change**, the smallest one that passes those tests.
6. **Full check:** `node tools/harness/check.mjs` must print `PASS`.
7. **Report:** each rule, the tests that cover it, and any question you asked and its answer.
