# Pull request checks

A pull request into `main` is tested on GitHub before it merges, so that nothing lands on `main` untested.
The check is the job `tests` of the workflow `.github/workflows/tests.yml`, and the pull request shows its result as the check `tests`.
That workflow comes in a pull request of its own, so until it is on `main`, no pull request but the one that adds it reports a `tests` check (see [Applying the ruleset](#applying-the-ruleset)).

## What main requires

`main` changes only by a pull request's merge, and takes a pull request only once its `tests` check has passed on a branch that is up to date with `main`.
So what a pull request lands on `main` has passed on the same tree, and a pull request that is behind `main` shows its merge blocked until it is brought up to date, as with GitHub's Update branch button, and its check passes again.
A push straight to `main` is refused to everyone, the admin too, even of a commit whose `tests` check passed on another branch.
Deleting `main` and force-pushing it are refused to everyone, the admin too.

The rule is a ruleset kept in the repo, `.github/rulesets/main.json`, in the form GitHub's rulesets API takes, so that a change to it goes through review like any other.
It targets the default branch alone, and has four rules:

- `required_status_checks` requires the check `tests` from GitHub Actions, with the branch up to date.
- `pull_request` requires a pull request for every change to `main`. It asks for no approving review, so the human who merges is the review, and an agent's push straight to `main` is refused though its commit passed `tests` on its own branch.
- `deletion` refuses deleting `main`.
- `non_fast_forward` refuses force-pushing it.

Only the admin role may bypass the ruleset, and only on a pull request: its bypass mode is `pull_request`, not `always`.
On a pull request, the admin gets past the check only by choosing to merge without waiting for the requirements.
Nobody else may get past it at all.
The admin may not bypass it on a push straight to `main` for two reasons:

- Hive cuts no release that needs a push straight to `main`, as a version commit would, so no work needs one.
- Every agent on this machine pushes with the admin's sign-in, so a bypass on a push would let any agent land a commit on `main` without the human's merge.

## Applying the ruleset

Editing the file changes nothing on GitHub until the admin applies it.
Apply it once `.github/workflows/tests.yml` is on `main`, or while the pull request that adds it is the only one waiting to merge into `main`: that pull request runs the workflow from its own branch, and is the first to pass the check.
Applied before then, every other pull request into `main` waits for a `tests` check that never comes, and merges only by the admin's bypass.

Run these from a checkout of `main` with the file as it should be, signed in to `gh` as the admin.
The first time, create the ruleset:

```sh
gh api --method POST 'repos/{owner}/{repo}/rulesets' --input .github/rulesets/main.json
```

After a change to the file, update the ruleset in place, by its id:

```sh
id=$(gh api 'repos/{owner}/{repo}/rulesets' --jq '.[] | select(.name == "main requires the tests check") | .id')
gh api --method PUT "repos/{owner}/{repo}/rulesets/$id" --input .github/rulesets/main.json
```

`gh api 'repos/{owner}/{repo}/rules/branches/main'` shows the rules `main` has on GitHub now.
