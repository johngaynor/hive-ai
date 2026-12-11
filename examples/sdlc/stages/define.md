Say what the ask below wants, as a Specification, before anyone plans or
builds it. Read the repositories enough to know what the ask touches, and
change nothing in them.

The Specification has three parts:

- **Why:** one or two lines on the reason: who can now do what, and why, or
  what is broken and who it affects.
- **Done when:** three to seven items that show the change is done. Each is
  an outcome, not work, and something a reviewer can check and see pass or
  fail without asking you what you meant. Cover the unhappy path a user would
  hit. A fix includes a test that fails before it and passes after.
- **Out of scope:** only when a reader would expect something this change
  will not do.

Keep to what the ask says. Hand off the Specification as this stage's
outputs, in full, since the stages after this one read it there.
