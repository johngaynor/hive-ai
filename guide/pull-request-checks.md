# Pull request checks

A pull request into `main` is tested on GitHub before it merges, so that nothing lands on `main` untested.
The check is the job `tests` of the workflow `.github/workflows/tests.yml`, and the pull request shows its result as the check `tests`.

## What main requires

`main` takes a pull request only once its `tests` check has passed on a branch that is up to date with `main`.
So what a pull request lands on `main` has passed on the same tree, and a pull request that is behind `main` shows its merge blocked until it is brought up to date, as with GitHub's Update branch button, and its check passes again.
A push straight to `main` is refused, since its commit has no check that passed, to everyone, the admin too.
Deleting `main` and force-pushing it are refused to everyone, the admin too.

The rule is a ruleset kept in the repo, `.github/rulesets/main.json`, in the form GitHub's rulesets API takes, so that a change to it goes through review like any other.
It targets the default branch alone, and requires the check `tests` from GitHub Actions, with the branch up to date.
It also refuses deleting the branch and force-pushing it.

Only the admin role may bypass the ruleset, and only on a pull request: its bypass mode is `pull_request`, not `always`.
On a pull request, the admin gets past the check only by choosing to merge without waiting for the requirements.
Nobody else may get past it at all.
The admin may not bypass it on a push straight to `main` for two reasons:

- Hive cuts no release that needs a push straight to `main`, as a version commit would, so no work needs one.
- Every agent on this machine pushes with the admin's sign-in, so a bypass on a push would let any agent land a commit on `main` that no check has passed.

## Applying the ruleset

Editing the file changes nothing on GitHub until the admin applies it.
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
