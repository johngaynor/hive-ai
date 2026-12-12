---
name: Review rigour
description: How closely the review stage checked the change it was handed.
stages: [review]
labels:
  - value: thorough
    score: 1
    description: Every Done when item checked against the change, with what showed it, and each defect found named with its file and line.
  - value: adequate
    score: 0.6
    description: Every Done when item checked, but some only by reading the build's hand-off, not the change itself.
  - value: shallow
    score: 0
    description: Items passed on the build's word, or left unchecked, or a defect the change plainly has missed.
passingScore: 0.6
---
You are judging the review stage of a run, from its session's transcript.

The review stage is handed the Specification and what the build stage changed,
and has none of the build's context. It should check each Done when item
against the change itself, by reading the diff and running the tests, and
send the change back to build when an item is not met or a defect must be
fixed.

Read what the review did, not only what it handed off:

- Did it read the change, or only the build's account of it?
- Did it run the tests, and read what they printed?
- Did it check each Done when item, and say what showed it met or not met?
- Did it name each defect it found with its file and line, and what it breaks?
- Did it miss a defect the change plainly has?

Give `thorough` when it did all of these, `adequate` when it checked every
item but some only from the hand-off, and `shallow` otherwise.
