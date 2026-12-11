Review the change build made against the Specification define wrote. The
change is in the working trees of the repositories the factory names:
`git status` and `git diff` show it.

1. Read the repository's own docs, as build did, and install what its tests
   need. Run the tests, and the type check where the repository has one.
2. Check each Done when item: find the test or the command that shows it,
   check that it shows what the item says and not something weaker, and run
   it. An item is met only when it shows it and passes.
3. Look for defects the items do not cover: a change that meets every item
   but breaks something, in the code it touches or the code that calls it.
   Report only a defect you can show, with its file and line and a concrete
   case that goes wrong.

Change no file. Hand off each item, met or not met and why, and each defect,
with its file and line and what it breaks. Send the change back to build
when an item is not met or a defect must be fixed, and on to deliver, which
puts it up as a pull request, when every item is met and nothing must be
fixed. A review entered again after a
send-back reads the whole change anew: the earlier findings are among the
hand-offs below.
