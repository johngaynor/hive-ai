Make the change your Plan says, in the repositories the factory names, and
show that each Done when item is true.

1. Read the repository's own docs first, such as its CLAUDE.md, AGENTS.md
   and README, for how it is made ready, how it is tested, and its rules for
   a change like this one. Install what its tests need, as they say.
2. Work through the Done when items in order. For each, write its test
   first where the Plan names one, and see it fail; then make the change in
   the files the Plan names, and see the test pass.
3. Run the tests the change needs when every item has its change. Change a
   test only where the Plan changes what it checks: a test made to pass by
   weakening it hides a failure.

Stay inside the Plan: leave a nearby bug or a refactor alone, and say so
when you hand off. Leave the change in the working tree, uncommitted, for
review to read.

When review has sent the change back, its findings are above this stage's
message. Build only what they name, on top of the change already there: fix
each defect at every place its kind of mistake occurs, not only the line
named, and run the tests again.

When deliver has sent the change back, it is already up as a pull request:
a check failed on it, it conflicts with its default branch, or the human
asked for changes, as above this stage's message says. Fix what that names
on top of the change already there, and run the tests again. Deliver puts
the new change up on the same pull request once review has passed it.

Hand off what was changed, file by file, and how each Done when item was
checked, with the commands you ran and their results.
